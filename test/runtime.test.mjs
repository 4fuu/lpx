import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Runtime } from '../dist/runtime.js';

function parseCookies(header = '') {
  const cookies = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

async function startFixture() {
  const sid = randomBytes(12).toString('hex');
  const sidSession = randomBytes(12).toString('hex');
  const active = new Set();
  let observationId = 0;
  const observations = [];

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const cookies = parseCookies(request.headers.cookie);
    const observation = {
      id: ++observationId,
      path: url.pathname,
      cookieNames: Object.keys(cookies).sort(),
      sidPresent: Object.hasOwn(cookies, 'sid'),
      sidValid: active.has(cookies.sid),
      sidSessionPresent: Object.hasOwn(cookies, 'sid_session'),
      sidSessionValid: active.has(cookies.sid_session),
      prefsPresent: Object.hasOwn(cookies, 'prefs'),
    };
    observations.push(observation);
    const noStore = { 'Cache-Control': 'no-store' };

    if (url.pathname === '/login') {
      active.add(sid);
      active.add(sidSession);
      response.writeHead(200, {
        ...noStore,
        'Content-Type': 'application/json',
        'Set-Cookie': [
          `sid=${sid}; HttpOnly; Path=/; Max-Age=3600; SameSite=Lax`,
          `sid_session=${sidSession}; HttpOnly; Path=/; SameSite=Lax`,
          'prefs=compact; Path=/; Max-Age=3600; SameSite=Lax',
        ],
      });
      response.end(JSON.stringify({ ok: true, observationId: observation.id }));
      return;
    }

    if (url.pathname === '/logout') {
      active.clear();
      response.writeHead(200, {
        ...noStore,
        'Content-Type': 'application/json',
        'Set-Cookie': [
          'sid=; HttpOnly; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
          'sid_session=; HttpOnly; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
          'prefs=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
        ],
      });
      response.end(JSON.stringify({ ok: true, observationId: observation.id }));
      return;
    }

    if (url.pathname === '/me') {
      response.writeHead(200, { ...noStore, 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        observationId: observation.id,
        cookieNames: observation.cookieNames,
        hasSid: observation.sidPresent,
        sidValid: observation.sidValid,
        hasSidSession: observation.sidSessionPresent,
        sidSessionValid: observation.sidSessionValid,
        hasPrefs: observation.prefsPresent,
      }));
      return;
    }

    if (url.pathname === '/state') {
      response.writeHead(200, { ...noStore, 'Content-Type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><title>runtime-state</title><main><input id="name"></main>');
      return;
    }

    response.writeHead(404, { ...noStore, 'Content-Type': 'text/plain' });
    response.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    base,
    observations,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function withTempRoot(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lpx-runtime-test-'));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function readMe(runtime, base) {
  await runtime.call('goto', { url: `${base}/me` });
  const text = await runtime.call('evaluate', { script: 'document.body.textContent' });
  return JSON.parse(text);
}

async function documentCookieNames(runtime) {
  const text = await runtime.call('evaluate', {
    script: `document.cookie.split(';').map((s) => s.trim().split('=')[0]).filter(Boolean).sort()`,
  });
  return JSON.parse(text);
}

async function readState(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function assertPrivateDirectory(dir) {
  const info = await stat(dir);
  assert.equal(info.mode & 0o777, 0o700);
  for (const name of await readdir(dir)) {
    assert.ok(!name.startsWith('.cookies-'), 'temporary cookie jar must be removed');
    assert.ok(!name.endsWith('.tmp'), 'temporary state file must be removed');
    const entry = await stat(path.join(dir, name));
    assert.equal(entry.mode & 0o777, 0o600, `${name} must be private`);
  }
}

test('isolates runtimes, keeps JS state across calls, and reopens after close', async () => {
  const fixture = await startFixture();
  try {
    await withTempRoot(async (root) => {
      const dirA = path.join(root, 'alpha');
      const dirB = path.join(root, 'beta');
      const alpha = new Runtime(dirA);
      const beta = new Runtime(dirB);
      try {
        await assertPrivateDirectory(dirA);
        assert.equal(alpha.active, false);
        const navigated = await alpha.call('goto', { url: `${fixture.base}/state` });
        assert.match(navigated, /Navigated/);
        assert.equal(alpha.active, true);

        await alpha.call('evaluate', {
          script: `window.__leak = 'alpha'; globalThis.__counter = 41; localStorage.setItem('probe-local', 'alpha'); document.cookie = 'client=alpha; Path=/'; 'stored'`,
        });
        const alphaNext = JSON.parse(await alpha.call('evaluate', {
          script: `({ leak: window.__leak, counter: globalThis.__counter, sum: globalThis.__counter + 1, local: localStorage.getItem('probe-local'), cookieNames: document.cookie.split(';').map((s) => s.trim().split('=')[0]).filter(Boolean).sort() })`,
        }));
        assert.deepEqual(alphaNext, {
          leak: 'alpha',
          counter: 41,
          sum: 42,
          local: 'alpha',
          cookieNames: ['client'],
        });

        await beta.call('goto', { url: `${fixture.base}/state` });
        const betaState = JSON.parse(await beta.call('evaluate', {
          script: `({ hasLeak: typeof window.__leak !== 'undefined', local: localStorage.getItem('probe-local'), cookieNames: document.cookie.split(';').map((s) => s.trim().split('=')[0]).filter(Boolean).sort() })`,
        }));
        assert.deepEqual(betaState, { hasLeak: false, local: null, cookieNames: [] });

        await assert.rejects(() => alpha.call('notATool'), /Tool not found/);
        assert.equal(alpha.active, true);
        await alpha.close();
        assert.equal(alpha.active, false);
        await alpha.call('goto', { url: `${fixture.base}/state` });
        assert.equal(alpha.active, true);
        const reopenedCookies = await documentCookieNames(alpha);
        assert.deepEqual(reopenedCookies, ['client']);
      } finally {
        await Promise.allSettled([alpha.close(), beta.close()]);
      }
      await assertPrivateDirectory(dirA);
      await assertPrivateDirectory(dirB);
    });
  } finally {
    await fixture.close();
  }
});

test('rejects oversized UTF-8 tool requests without killing the live page', async () => {
  const fixture = await startFixture();
  try {
    await withTempRoot(async (root) => {
      const runtime = new Runtime(path.join(root, 'session'));
      try {
        await runtime.call('goto', { url: `${fixture.base}/state` });
        await runtime.call('evaluate', { script: `window.__keep = 42; 'ok'` });
        const started = Date.now();
        await assert.rejects(
          () => runtime.call('fill', { selector: '#name', value: 'a'.repeat(66000) }),
          /64 KiB/,
        );
        await assert.rejects(
          () => runtime.call('fill', { selector: '#name', value: 'é'.repeat(33000) }),
          /64 KiB/,
        );
        assert.ok(Date.now() - started < 2000, 'oversized requests must reject without waiting for a timeout');
        const state = JSON.parse(await runtime.call('evaluate', {
          script: `({ keep: window.__keep, title: document.title })`,
        }));
        assert.deepEqual(state, { keep: 42, title: 'runtime-state' });
      } finally {
        await runtime.close().catch(() => undefined);
      }
    });
  } finally {
    await fixture.close();
  }
});

test('refuses non-regular export destinations without closing the live page', async () => {
  const fixture = await startFixture();
  try {
    await withTempRoot(async (root) => {
      const runtime = new Runtime(path.join(root, 'session'));
      const socketPath = path.join(root, 'export.sock');
      const linkPath = path.join(root, 'export-link');
      const targetPath = path.join(root, 'target.json');
      const socketServer = net.createServer();
      await new Promise((resolve, reject) => {
        socketServer.once('error', reject);
        socketServer.listen(socketPath, resolve);
      });
      await writeFile(targetPath, 'keep', { mode: 0o600 });
      await symlink(targetPath, linkPath);
      try {
        await runtime.call('goto', { url: `${fixture.base}/state` });
        await runtime.call('evaluate', { script: `window.__live = 7; 'ok'` });
        assert.equal(runtime.active, true);

        await assert.rejects(() => runtime.exportState(socketPath), /regular file/);
        assert.equal((await lstat(socketPath)).isSocket(), true);
        assert.equal(runtime.active, true);
        await assert.rejects(() => runtime.exportState(linkPath), /regular file/);
        assert.equal((await lstat(linkPath)).isSymbolicLink(), true);
        assert.equal(await readFile(targetPath, 'utf8'), 'keep');
        await assert.rejects(() => runtime.exportState(root), /regular file/);
        assert.equal(runtime.active, true);

        const state = JSON.parse(await runtime.call('evaluate', {
          script: `({ live: window.__live })`,
        }));
        assert.deepEqual(state, { live: 7 });
      } finally {
        await runtime.close().catch(() => undefined);
        await new Promise((resolve) => socketServer.close(resolve));
      }
    });
  } finally {
    await fixture.close();
  }
});

test('preserves the live page when an export parent is missing or unusable', async () => {
  const fixture = await startFixture();
  try {
    await withTempRoot(async (root) => {
      const runtime = new Runtime(path.join(root, 'session'));
      const missingParent = path.join(root, 'missing-parent', 'out.json');
      const notDirectory = path.join(root, 'not-a-directory');
      const lockedDirectory = path.join(root, 'locked');
      await writeFile(notDirectory, 'file', { mode: 0o600 });
      await mkdir(lockedDirectory, { mode: 0o700 });
      const testReadOnly = typeof process.getuid === 'function' && process.getuid() !== 0;
      if (testReadOnly) await chmod(lockedDirectory, 0o500);
      try {
        await runtime.call('goto', { url: `${fixture.base}/state` });
        await runtime.call('evaluate', { script: `window.__exportLive = 11; 'ok'` });
        assert.equal(runtime.active, true);

        await assert.rejects(() => runtime.exportState(missingParent), /ENOENT|no such file/i);
        assert.equal(runtime.active, true);
        await assert.rejects(
          () => runtime.exportState(path.join(notDirectory, 'out.json')),
          /ENOTDIR|not a directory/i,
        );
        assert.equal(runtime.active, true);
        if (testReadOnly) {
          await assert.rejects(
            () => runtime.exportState(path.join(lockedDirectory, 'out.json')),
            /EACCES|permission denied/i,
          );
          assert.equal(runtime.active, true);
        }

        const state = JSON.parse(await runtime.call('evaluate', {
          script: `({ live: window.__exportLive })`,
        }));
        assert.deepEqual(state, { live: 11 });
        const leftovers = (await readdir(root)).filter((name) => name.endsWith('.tmp'));
        assert.deepEqual(leftovers, []);
      } finally {
        if (testReadOnly) await chmod(lockedDirectory, 0o700);
        await runtime.close().catch(() => undefined);
      }
    });
  } finally {
    await fixture.close();
  }
});

test('restores HttpOnly cookies after restart and leaves no stale state after logout', async () => {
  const fixture = await startFixture();
  try {
    await withTempRoot(async (root) => {
      const dir = path.join(root, 'session');
      const exported = path.join(root, 'exported.json');
      const runtime = new Runtime(dir);
      try {
        await runtime.call('goto', { url: `${fixture.base}/login` });
        const loggedIn = await readMe(runtime, fixture.base);
        assert.equal(loggedIn.hasSid, true);
        assert.equal(loggedIn.sidValid, true);
        assert.equal(loggedIn.hasSidSession, true);
        assert.equal(loggedIn.sidSessionValid, true);
        assert.deepEqual(await documentCookieNames(runtime), ['prefs']);

        await runtime.exportState(exported);
        const exportedCookies = await readState(exported);
        const names = exportedCookies.map((cookie) => cookie.name).sort();
        assert.deepEqual(names, ['prefs', 'sid', 'sid_session']);
        assert.equal(exportedCookies.find((cookie) => cookie.name === 'sid').httpOnly, true);
        assert.equal(exportedCookies.find((cookie) => cookie.name === 'sid_session').httpOnly, true);
        assert.equal((await stat(exported)).mode & 0o777, 0o600);

        const afterExportReopen = await readMe(runtime, fixture.base);
        assert.equal(afterExportReopen.hasSid, true);
        assert.equal(afterExportReopen.sidValid, true);
        await runtime.close();
        await assertPrivateDirectory(dir);

        const restarted = await readMe(runtime, fixture.base);
        assert.equal(restarted.hasSid, true);
        assert.equal(restarted.sidValid, true);
        assert.equal(restarted.hasSidSession, true);
        assert.equal(restarted.sidSessionValid, true);
        assert.deepEqual(await documentCookieNames(runtime), ['prefs']);

        await runtime.call('goto', { url: `${fixture.base}/logout` });
        const loggedOut = await readMe(runtime, fixture.base);
        assert.equal(loggedOut.hasSid, false);
        assert.equal(loggedOut.hasSidSession, false);
        assert.deepEqual(loggedOut.cookieNames, []);
        await runtime.close();

        await runtime.exportState(exported);
        assert.deepEqual(await readState(exported), []);

        const afterLogoutRestart = await readMe(runtime, fixture.base);
        assert.equal(afterLogoutRestart.hasSid, false);
        assert.equal(afterLogoutRestart.hasSidSession, false);
        assert.deepEqual(afterLogoutRestart.cookieNames, []);
      } finally {
        await runtime.close().catch(() => undefined);
      }
      await assertPrivateDirectory(dir);
    });
  } finally {
    await fixture.close();
  }
});

test('validates imports before closing, preserves live state, and clears cookies', async () => {
  const fixture = await startFixture();
  try {
    await withTempRoot(async (root) => {
      const source = new Runtime(path.join(root, 'source'));
      const target = new Runtime(path.join(root, 'target'));
      const state = path.join(root, 'state.json');
      try {
        await source.call('goto', { url: `${fixture.base}/login` });
        await source.exportState(state);
        await source.close();

        await target.importState(state);
        const imported = await readMe(target, fixture.base);
        assert.equal(imported.hasSid, true);
        assert.equal(imported.sidValid, true);
        assert.equal(target.active, true);
        await target.call('evaluate', { script: `window.__importLive = 99; 'ok'` });

        const missing = path.join(root, 'missing.json');
        await assert.rejects(() => target.importState(missing), /does not exist/);
        assert.equal(target.active, true);
        assert.equal(await target.call('evaluate', { script: 'window.__importLive' }), '99');

        const invalidFiles = [
          ['object.json', '{}', /JSON array/],
          ['malformed.json', '{', /valid JSON/],
          ['bad-cookie.json', JSON.stringify([{ name: 'bad', value: 42, domain: '127.0.0.1', path: '/' }]), /invalid value/],
          ['oversized.json', JSON.stringify([{ name: 'big', value: 'x'.repeat(1024 * 1024), domain: '127.0.0.1', path: '/' }]), /1 MiB/],
        ];
        for (const [name, contents, pattern] of invalidFiles) {
          const file = path.join(root, name);
          await writeFile(file, contents, { mode: 0o600 });
          await assert.rejects(() => target.importState(file), pattern);
          assert.equal(target.active, true);
          assert.equal(await target.call('evaluate', { script: 'window.__importLive' }), '99');
        }

        const stillValid = await readMe(target, fixture.base);
        assert.equal(stillValid.sidValid, true);
        await target.close();
        assert.equal(target.active, false);
        const persisted = await readMe(target, fixture.base);
        assert.equal(persisted.sidValid, true);

        await target.clear();
        const cleared = await readMe(target, fixture.base);
        assert.equal(cleared.hasSid, false);
        assert.equal(cleared.sidSessionValid, false);
        assert.deepEqual(cleared.cookieNames, []);

        const clearedState = path.join(root, 'cleared.json');
        await target.exportState(clearedState);
        assert.deepEqual(await readState(clearedState), []);
      } finally {
        await Promise.allSettled([source.close(), target.close()]);
      }
    });
  } finally {
    await fixture.close();
  }
});

async function writeFakeBrowser(root) {
  const script = path.join(root, 'fake-lightpanda.mjs');
  await writeFile(script, `#!/usr/bin/env node
import fs from 'node:fs';

const counterFile = process.env.FAKE_LPX_COUNTER;
const mode = process.env.FAKE_LPX_MODE ?? 'normal';
const jarIndex = process.argv.indexOf('--cookie-jar');
const jar = jarIndex >= 0 ? process.argv[jarIndex + 1] : null;
const count = Number(fs.readFileSync(counterFile, 'utf8')) || 0;
fs.writeFileSync(counterFile, String(count + 1));
let buffer = '';

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\\n');
}

function handle(message) {
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-lightpanda', version: '1.0.0' },
      },
    });
    return;
  }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'tools/call') {
    if (mode === 'hang') return;
    if (count === 0) process.exit(7);
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { content: [{ type: 'text', text: 'ok' }], isError: false },
    });
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) handle(JSON.parse(line));
    newline = buffer.indexOf('\\n');
  }
});
process.stdin.on('end', () => {
  if (jar) fs.writeFileSync(jar, mode === 'bad-jar' ? 'not-json\\n' : '[]\\n', { mode: 0o600 });
  process.exit(0);
});
`, { mode: 0o755 });
  await chmod(script, 0o755);
  return script;
}

test('cleans a reserved export output when close fails', async () => {
  await withTempRoot(async (root) => {
    const fake = await writeFakeBrowser(root);
    const counter = path.join(root, 'counter');
    await writeFile(counter, '1');
    const oldBinary = process.env.LIGHTPANDA_EXECUTABLE_PATH;
    const oldCounter = process.env.FAKE_LPX_COUNTER;
    const oldMode = process.env.FAKE_LPX_MODE;
    process.env.LIGHTPANDA_EXECUTABLE_PATH = fake;
    process.env.FAKE_LPX_COUNTER = counter;
    process.env.FAKE_LPX_MODE = 'bad-jar';
    const runtime = new Runtime(path.join(root, 'session'));
    const output = path.join(root, 'out.json');
    try {
      assert.equal(await runtime.call('goto', { url: 'http://127.0.0.1/' }), 'ok');
      await assert.rejects(() => runtime.exportState(output), /Temporary cookie jar is not valid JSON/);
      assert.equal(runtime.active, false);
      const leftovers = (await readdir(root)).filter(
        (name) => name.startsWith('.out.json.') && name.endsWith('.tmp'),
      );
      assert.deepEqual(leftovers, []);
      await assert.rejects(() => lstat(output), /ENOENT/);
    } finally {
      await runtime.close().catch(() => undefined);
      if (oldBinary === undefined) delete process.env.LIGHTPANDA_EXECUTABLE_PATH;
      else process.env.LIGHTPANDA_EXECUTABLE_PATH = oldBinary;
      if (oldCounter === undefined) delete process.env.FAKE_LPX_COUNTER;
      else process.env.FAKE_LPX_COUNTER = oldCounter;
      if (oldMode === undefined) delete process.env.FAKE_LPX_MODE;
      else process.env.FAKE_LPX_MODE = oldMode;
    }
  });
});

test('does not replay a call after process death', async () => {
  await withTempRoot(async (root) => {
    const fake = await writeFakeBrowser(root);
    const counter = path.join(root, 'counter');
    await writeFile(counter, '0');
    const oldBinary = process.env.LIGHTPANDA_EXECUTABLE_PATH;
    const oldCounter = process.env.FAKE_LPX_COUNTER;
    const oldMode = process.env.FAKE_LPX_MODE;
    process.env.LIGHTPANDA_EXECUTABLE_PATH = fake;
    process.env.FAKE_LPX_COUNTER = counter;
    process.env.FAKE_LPX_MODE = 'normal';
    const runtime = new Runtime(path.join(root, 'death'));
    try {
      await assert.rejects(() => runtime.call('goto', { url: 'http://127.0.0.1/' }), /exited|code 7/);
      assert.equal(runtime.active, false);
      assert.equal(await readFile(counter, 'utf8'), '1');

      const result = await runtime.call('goto', { url: 'http://127.0.0.1/' });
      assert.equal(result, 'ok');
      assert.equal(runtime.active, true);
      assert.equal(await readFile(counter, 'utf8'), '2');
    } finally {
      await runtime.close().catch(() => undefined);
      if (oldBinary === undefined) delete process.env.LIGHTPANDA_EXECUTABLE_PATH;
      else process.env.LIGHTPANDA_EXECUTABLE_PATH = oldBinary;
      if (oldCounter === undefined) delete process.env.FAKE_LPX_COUNTER;
      else process.env.FAKE_LPX_COUNTER = oldCounter;
      if (oldMode === undefined) delete process.env.FAKE_LPX_MODE;
      else process.env.FAKE_LPX_MODE = oldMode;
    }
  });
});

test('bounds a hung tool call and kills the process', async () => {
  await withTempRoot(async (root) => {
    const fake = await writeFakeBrowser(root);
    const counter = path.join(root, 'counter');
    await writeFile(counter, '0');
    const oldBinary = process.env.LIGHTPANDA_EXECUTABLE_PATH;
    const oldCounter = process.env.FAKE_LPX_COUNTER;
    const oldMode = process.env.FAKE_LPX_MODE;
    process.env.LIGHTPANDA_EXECUTABLE_PATH = fake;
    process.env.FAKE_LPX_COUNTER = counter;
    process.env.FAKE_LPX_MODE = 'hang';
    const runtime = new Runtime(path.join(root, 'hang'));
    const started = Date.now();
    try {
      await assert.rejects(
        () => runtime.call('goto', { url: 'http://127.0.0.1/', timeout: 50 }),
        /timed out/,
      );
      assert.equal(runtime.active, false);
      assert.ok(Date.now() - started < 5000, 'hung call should be bounded');
      assert.equal(await readFile(counter, 'utf8'), '1');
    } finally {
      await runtime.close().catch(() => undefined);
      if (oldBinary === undefined) delete process.env.LIGHTPANDA_EXECUTABLE_PATH;
      else process.env.LIGHTPANDA_EXECUTABLE_PATH = oldBinary;
      if (oldCounter === undefined) delete process.env.FAKE_LPX_COUNTER;
      else process.env.FAKE_LPX_COUNTER = oldCounter;
      if (oldMode === undefined) delete process.env.FAKE_LPX_MODE;
      else process.env.FAKE_LPX_MODE = oldMode;
    }
  });
});
