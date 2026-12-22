import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  access,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { request } from '../dist/client.js';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const daemonSource = path.resolve(testDirectory, '../dist/daemon.js');
const clientSource = path.resolve(testDirectory, '../dist/client.js');

const STUB_RUNTIME = `
import { appendFileSync } from 'node:fs';
import path from 'node:path';

export class Runtime {
  constructor(dir) {
    this.dir = dir;
    this.live = false;
  }
  get active() {
    return this.live;
  }
  async call(tool, args) {
    this.live = true;
    return 'called:' + tool;
  }
  async close() {
    const name = path.basename(this.dir);
    appendFileSync(process.env.STUB_LOG, 'close:' + name + '\\n');
    this.live = false;
    if (process.env.FAIL_CLOSE_SESSION === name) {
      throw new Error('cookie save failed for ' + name);
    }
  }
  async importState(filePath) {
    this.live = false;
    appendFileSync(process.env.STUB_LOG, 'import:' + path.basename(this.dir) + ':' + filePath + '\\n');
  }
  async exportState(filePath) {
    if (filePath.endsWith('preclose.sock')) {
      throw new Error('Export destination must be a regular file');
    }
    appendFileSync(process.env.STUB_LOG, 'export:' + path.basename(this.dir) + ':' + filePath + '\\n');
    this.live = false;
    if (filePath.endsWith('postclose.sock')) {
      throw new Error('disk full');
    }
  }
  async clear() {
    this.live = false;
    appendFileSync(process.env.STUB_LOG, 'clear:' + path.basename(this.dir) + '\\n');
  }
  async html() {
    if (!this.live) {
      throw new Error('NO_PAGE: no page is loaded');
    }
    return '<html>ok</html>';
  }
}
`;

const STUB_PAGE = `
import { appendFileSync } from 'node:fs';

export async function runPage(runtime, op, args) {
  if (op === 'open') {
    await runtime.call('open', {});
    if (args[2] === '[invalid') {
      throw new Error('invalid selector');
    }
    return 'opened';
  }
  if (op === 'fail-before') {
    throw new Error('invalid url');
  }
  if (op === 'html') {
    return runtime.html();
  }
  if (op === 'echo') {
    return args[0] ?? '';
  }
  if (op === 'large') {
    return 'z'.repeat(Number(args[0] ?? '0'));
  }
  if (op === 'delay') {
    const ms = Number(args[0] ?? '0');
    appendFileSync(process.env.STUB_LOG, 'begin:delay:' + ms + '\\n');
    await new Promise((resolve) => setTimeout(resolve, ms));
    appendFileSync(process.env.STUB_LOG, 'end:delay:' + ms + '\\n');
    return 'delayed';
  }
  if (op === 'fill') {
    throw new Error('cannot fill ' + (args[1] ?? ''));
  }
  return op + ':' + args.join(',');
}
`;

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function withHome(home, callback) {
  const previous = process.env.LPX_HOME;
  process.env.LPX_HOME = home;
  try {
    return await callback();
  } finally {
    if (previous === undefined) {
      delete process.env.LPX_HOME;
    } else {
      process.env.LPX_HOME = previous;
    }
  }
}

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function canConnect(socketPath) {
  return new Promise((resolve) => {
    const socket = createConnection({ path: socketPath });
    let settled = false;
    let timer;
    const finish = (connected) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
      socket.destroy();
      resolve(connected);
    };
    const onConnect = () => finish(true);
    const onError = () => finish(false);
    socket.on('error', () => {});
    timer = setTimeout(() => finish(false), 200);
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

async function waitForSocket(socketPath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await canConnect(socketPath)) {
      return;
    }
    await sleep(20);
  }
  throw new Error(`socket did not become ready: ${socketPath}`);
}

async function waitForLog(logPath, needle, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await readFile(logPath, 'utf8').catch(() => '');
    if (text.includes(needle)) {
      return text;
    }
    await sleep(20);
  }
  throw new Error(`log did not contain ${needle}`);
}

function waitForChildExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      reject(new Error('daemon did not exit'));
    }, timeoutMs);
    const onExit = (code) => {
      clearTimeout(timer);
      resolve(code);
    };
    child.once('exit', onExit);
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function waitForPidGone(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) {
      return;
    }
    await sleep(25);
  }
  throw new Error(`daemon pid ${pid} did not exit`);
}

async function startStubDaemon({ idleMs, failCloseSession }) {
  const root = await mkdtemp(path.join(tmpdir(), 'lpx-stub-daemon-'));
  const daemonDirectory = path.join(root, 'daemon');
  const home = path.join(root, 'home');
  const logPath = path.join(root, 'stub.log');
  await mkdir(daemonDirectory, { recursive: true });
  await copyFile(daemonSource, path.join(daemonDirectory, 'daemon.js'));
  await copyFile(clientSource, path.join(daemonDirectory, 'client.js'));
  await writeFile(path.join(daemonDirectory, 'runtime.js'), STUB_RUNTIME);
  await writeFile(path.join(daemonDirectory, 'page.js'), STUB_PAGE);
  const child = spawn(process.execPath, [path.join(daemonDirectory, 'daemon.js')], {
    env: {
      ...process.env,
      LPX_HOME: home,
      LPX_IDLE_MS: String(idleMs),
      STUB_LOG: logPath,
      FAIL_CLOSE_SESSION: failCloseSession ?? '',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  try {
    await waitForSocket(path.join(home, 'daemon.sock'));
  } catch (error) {
    child.kill('SIGKILL');
    await waitForChildExit(child, 2000).catch(() => {});
    await rm(root, { recursive: true, force: true });
    throw new Error(`${error.message}\n${stderr}`);
  }
  return {
    root,
    home,
    logPath,
    child,
    async cleanup() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await waitForChildExit(child, 2000).catch(() => {});
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('session ops are isolated, serialized, bounded, and redact fill input', async () => {
  const daemon = await startStubDaemon({ idleMs: 60000 });
  try {
    await withHome(daemon.home, async () => {
      assert.equal(await request('alpha', 'echo', ['hello']), 'hello');
      assert.equal(await request('beta', 'echo', ['world']), 'world');
      assert.equal(await request('observer', 'sessions', []), 'alpha\nbeta');
      assert.equal(await request('unused', 'clear', []), '');
      assert.equal(await request('observer', 'sessions', []), 'alpha\nbeta');

      const first = request('alpha', 'delay', ['120']);
      await waitForLog(daemon.logPath, 'begin:delay:120');
      const second = request('alpha', 'delay', ['10']);
      assert.deepEqual(await Promise.all([first, second]), ['delayed', 'delayed']);
      const delayLog = await readFile(daemon.logPath, 'utf8');
      const beginLong = delayLog.indexOf('begin:delay:120');
      const endLong = delayLog.indexOf('end:delay:120');
      const beginShort = delayLog.indexOf('begin:delay:10');
      const endShort = delayLog.indexOf('end:delay:10');
      assert.ok(
        beginLong >= 0 && endLong > beginLong && beginShort > endLong && endShort > beginShort,
        delayLog,
      );

      const statePath = path.join(daemon.root, 'state.json');
      assert.equal(await request('alpha', 'import', [statePath]), '');
      assert.equal(await request('alpha', 'export', [statePath]), '');
      assert.equal(await request('alpha', 'clear', []), '');
      assert.equal(await request('observer', 'sessions', []), 'beta');
      const runtimeLog = await readFile(daemon.logPath, 'utf8');
      assert.ok(runtimeLog.includes(`import:alpha:${statePath}`), runtimeLog);
      assert.ok(runtimeLog.includes(`export:alpha:${statePath}`), runtimeLog);
      assert.ok(runtimeLog.includes('clear:alpha'), runtimeLog);

      await assert.rejects(
        request('alpha', 'export', ['relative-state.json']),
        /requires an absolute path/,
      );

      const large = 'z'.repeat(256 * 1024);
      assert.equal(await request('beta', 'large', [String(large.length)]), large);
      await assert.rejects(request('beta', 'echo', ['x'.repeat(70 * 1024)]), /request too large/);

      const secret = 'super-secret-fill-value';
      await assert.rejects(request('alpha', 'fill', ['#input', secret]), (error) => {
        assert.ok(error instanceof Error);
        assert.ok(!error.message.includes(secret), error.message);
        assert.ok(error.message.includes('[redacted]'), error.message);
        return true;
      });

      assert.equal(await request('alpha', 'close', []), '');
      assert.equal(await request('observer', 'sessions', []), 'beta');
      await assert.rejects(request('../escape', 'sessions', []), /invalid session name/);
    });
  } finally {
    await daemon.cleanup();
  }
});

test('state operations do not leave unused or closed sessions active', async () => {
  const daemon = await startStubDaemon({ idleMs: 60000 });
  try {
    await withHome(daemon.home, async () => {
      const statePath = path.join(daemon.root, 'state.json');
      assert.equal(await request('unused-clear', 'clear', []), '');
      assert.equal(await request('observer', 'sessions', []), '');
      assert.equal(await request('unused-import', 'import', [statePath]), '');
      assert.equal(await request('observer', 'sessions', []), '');
      assert.equal(await request('unused-export', 'export', [statePath]), '');
      assert.equal(await request('observer', 'sessions', []), '');

      assert.equal(await request('active', 'echo', ['value']), 'value');
      assert.equal(await request('observer', 'sessions', []), 'active');
      assert.equal(await request('active', 'clear', []), '');
      assert.equal(await request('observer', 'sessions', []), '');
    });
  } finally {
    await daemon.cleanup();
  }
});

test('export pre-close failure keeps live runtime attached and rejects internal targets', async () => {
  const daemon = await startStubDaemon({ idleMs: 60000 });
  try {
    await withHome(daemon.home, async () => {
      assert.equal(await request('a', 'open', ['http://example.test']), 'opened');
      assert.equal(await request('observer', 'sessions', []), 'a');

      const assertStillLive = async () => {
        assert.equal(await request('observer', 'sessions', []), 'a');
        assert.equal(await request('a', 'html', []), '<html>ok</html>');
      };

      await assert.rejects(
        request('a', 'export', [path.join(daemon.home, 'daemon.sock')]),
        /Export destination must be a regular file/,
      );
      await assertStillLive();

      await assert.rejects(
        request('a', 'export', [path.join(daemon.home, 'daemon.lock')]),
        /Export destination cannot be an internal LPX file/,
      );
      await assertStillLive();

      await assert.rejects(
        request('a', 'export', [path.join(daemon.home, 'sessions', 'a', 'cookies.json')]),
        /Export destination cannot be an internal LPX file/,
      );
      await assertStillLive();

      await assert.rejects(
        request('a', 'export', [path.join(daemon.home, 'DAEMON.LOCK')]),
        /Export destination cannot be an internal LPX file/,
      );
      await assertStillLive();

      await assert.rejects(
        request('a', 'export', [path.join(daemon.home, 'SESSIONS', 'a', 'cookies.json')]),
        /Export destination cannot be an internal LPX file/,
      );
      await assertStillLive();

      const internalLink = path.join(daemon.root, 'lock-link');
      await symlink(path.join(daemon.home, 'daemon.lock'), internalLink);
      await assert.rejects(
        request('a', 'export', [internalLink]),
        /Export destination must be a regular file/,
      );
      await assertStillLive();

      await assert.rejects(
        request('a', 'export', [path.join(daemon.root, 'preclose.sock')]),
        /Export destination must be a regular file/,
      );
      await assertStillLive();

      await assert.rejects(
        request('a', 'export', [path.join(daemon.root, 'postclose.sock')]),
        /disk full/,
      );
      assert.equal(await request('observer', 'sessions', []), '');
      await assert.rejects(request('a', 'html', []), /NO_PAGE|no page is loaded/);
    });
  } finally {
    await daemon.cleanup();
  }
});

test('idle timeout closes idle sessions and exits daemon', async () => {
  const daemon = await startStubDaemon({ idleMs: 1000 });
  try {
    await withHome(daemon.home, async () => {
      assert.equal(await request('alpha', 'echo', ['a']), 'a');
      await sleep(700);
      assert.equal(await request('beta', 'echo', ['b']), 'b');
      assert.equal(await request('observer', 'sessions', []), 'alpha\nbeta');
      await sleep(250);

      let sawAlphaGone = false;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const sessions = await request('observer', 'sessions', []);
        if (!sessions.split('\n').includes('alpha')) {
          assert.equal(sessions, 'beta');
          sawAlphaGone = true;
          break;
        }
        await sleep(30);
      }
      assert.equal(sawAlphaGone, true);

      const code = await waitForChildExit(daemon.child, 5000);
      assert.equal(code, 0);
      const log = await readFile(daemon.logPath, 'utf8');
      assert.match(log, /close:alpha/);
      assert.match(log, /close:beta/);
      assert.equal(await pathExists(path.join(daemon.home, 'daemon.sock')), false);
      assert.equal(await pathExists(path.join(daemon.home, 'daemon.lock')), false);
    });
  } finally {
    await daemon.cleanup();
  }
});

test('stop flushes in-flight work and exits daemon', async () => {
  const daemon = await startStubDaemon({ idleMs: 60000 });
  try {
    await withHome(daemon.home, async () => {
      const inflight = request('alpha', 'delay', ['200']);
      await waitForLog(daemon.logPath, 'begin:delay:200');
      const stopping = request('observer', 'stop', []);
      const [delayed, stopped] = await Promise.all([inflight, stopping]);
      assert.equal(delayed, 'delayed');
      assert.equal(stopped, '');

      const code = await waitForChildExit(daemon.child, 5000);
      assert.equal(code, 0);
      const log = await readFile(daemon.logPath, 'utf8');
      assert.match(log, /close:alpha/);
      assert.equal(await pathExists(path.join(daemon.home, 'daemon.sock')), false);
      assert.equal(await pathExists(path.join(daemon.home, 'daemon.lock')), false);
    });
  } finally {
    await daemon.cleanup();
  }
});

test('stop propagates close failures after trying all sessions', async () => {
  const daemon = await startStubDaemon({ idleMs: 60000, failCloseSession: 'alpha' });
  try {
    await withHome(daemon.home, async () => {
      assert.equal(await request('alpha', 'echo', ['a']), 'a');
      assert.equal(await request('beta', 'echo', ['b']), 'b');
      assert.equal(await request('observer', 'sessions', []), 'alpha\nbeta');

      await assert.rejects(request('observer', 'stop', []), (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /cookie save failed for alpha/);
        return true;
      });
      const code = await waitForChildExit(daemon.child, 5000);
      assert.equal(code, 1);
      const log = await readFile(daemon.logPath, 'utf8');
      assert.match(log, /close:alpha/);
      assert.match(log, /close:beta/);
      assert.equal(await pathExists(path.join(daemon.home, 'daemon.sock')), false);
      assert.equal(await pathExists(path.join(daemon.home, 'daemon.lock')), false);
    });
  } finally {
    await daemon.cleanup();
  }
});

test('insecure or unsafe LPX_HOME is rejected before connecting', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lpx-home-test-'));
  try {
    const insecure = path.join(root, 'insecure');
    await mkdir(insecure);
    await chmod(insecure, 0o755);
    await withHome(insecure, async () => {
      await assert.rejects(request('session', 'sessions', []), /LPX_HOME must not be accessible/);
    });
    assert.equal((await stat(insecure)).mode & 0o777, 0o755);
    assert.equal(await pathExists(path.join(insecure, 'daemon.sock')), false);
    assert.equal(await pathExists(path.join(insecure, 'daemon.lock')), false);

    const ownerOnly = path.join(root, 'owner-only');
    await mkdir(ownerOnly);
    await chmod(ownerOnly, 0o500);
    await withHome(ownerOnly, async () => {
      await assert.rejects(request('session', 'sessions', []), /LPX_HOME must be accessible/);
    });
    assert.equal((await stat(ownerOnly)).mode & 0o777, 0o500);

    const target = path.join(root, 'target');
    await mkdir(target);
    await chmod(target, 0o700);
    const link = path.join(root, 'link');
    await symlink(target, link);
    await withHome(link, async () => {
      await assert.rejects(request('session', 'sessions', []), /LPX_HOME must not be a symlink/);
    });
    assert.equal((await stat(target)).mode & 0o777, 0o700);
    assert.equal(await pathExists(path.join(target, 'daemon.sock')), false);

    const longHome = path.join(root, 'x'.repeat(120));
    await withHome(longHome, async () => {
      await assert.rejects(request('session', 'sessions', []), /Unix socket path is too long/);
      await assert.rejects(request('session', 'stop', []), /Unix socket path is too long/);
    });
    assert.equal(await pathExists(longHome), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('failed page commands reflect runtime.active in session listing', async () => {
  const daemon = await startStubDaemon({ idleMs: 60000 });
  try {
    await withHome(daemon.home, async () => {
      await assert.rejects(
        request('live', 'open', ['http://example.test', '--wait-selector', '[invalid']),
        /invalid selector/,
      );
      assert.equal(await request('observer', 'sessions', []), 'live');
      assert.equal(await request('live', 'html', []), '<html>ok</html>');

      await assert.rejects(request('dead', 'fail-before', []), /invalid url/);
      assert.equal(await request('observer', 'sessions', []), 'live');
      await assert.rejects(request('dead', 'html', []), /NO_PAGE|no page is loaded/);
    });
  } finally {
    await daemon.cleanup();
  }
});

test('cold stop does not spawn and startup permission failures surface promptly', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lpx-perm-'));
  const home = path.join(root, 'home');
  const sessions = path.join(home, 'sessions');
  await mkdir(home, { recursive: true });
  await chmod(home, 0o700);
  await mkdir(sessions);
  await chmod(sessions, 0o755);
  try {
    await withHome(home, async () => {
      const started = Date.now();
      await assert.rejects(
        request('session', 'sessions', []),
        /Sessions directory must not be accessible/,
      );
      assert.ok(Date.now() - started < 2000);
      assert.equal(await pathExists(path.join(home, 'daemon.sock')), false);
      assert.equal(await pathExists(path.join(home, 'daemon.lock')), false);
      assert.equal(await pathExists(path.join(home, 'daemon.start.lock')), false);

      const stopStarted = Date.now();
      assert.equal(await request('session', 'stop', []), '');
      assert.ok(Date.now() - stopStarted < 2000);
      assert.equal(await pathExists(path.join(home, 'daemon.sock')), false);
      assert.equal(await pathExists(path.join(home, 'daemon.lock')), false);
      assert.equal(await pathExists(path.join(home, 'daemon.start.lock')), false);
    });

    const missingHome = path.join(root, 'missing-home');
    await withHome(missingHome, async () => {
      assert.equal(await request('session', 'stop', []), '');
    });
    assert.equal(await pathExists(missingHome), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stop and session list propagate socket permission errors after mode restore', async () => {
  const daemon = await startStubDaemon({ idleMs: 60000 });
  const skipModeCheck = typeof process.getuid === 'function' && process.getuid() === 0;
  try {
    await withHome(daemon.home, async () => {
      const socketPath = path.join(daemon.home, 'daemon.sock');
      const lockPath = path.join(daemon.home, 'daemon.lock');
      const spawnLockPath = path.join(daemon.home, 'daemon.start.lock');
      const lock = JSON.parse(await readFile(lockPath, 'utf8'));
      await chmod(socketPath, 0o000);
      try {
        if (!skipModeCheck) {
          const assertPermissionError = (error) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /EACCES|permission denied/i);
            return true;
          };
          await assert.rejects(request('observer', 'stop', []), assertPermissionError);
          await assert.rejects(request('observer', 'sessions', []), assertPermissionError);
          assert.equal(isAlive(lock.pid), true);
          assert.equal(await pathExists(socketPath), true);
          assert.equal(await pathExists(spawnLockPath), false);
        }
      } finally {
        await chmod(socketPath, 0o600);
      }

      assert.equal(await request('observer', 'stop', []), '');
      const code = await waitForChildExit(daemon.child, 5000);
      assert.equal(code, 0);
      assert.equal(await pathExists(socketPath), false);
      assert.equal(await pathExists(lockPath), false);
    });
  } finally {
    await daemon.cleanup();
  }
});

test('real request keeps live page after rejected export', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'lpx-real-'));
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end('<html><body><h1>real-page-ok</h1></body></html>');
  });
  let pid;
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    const url = `http://127.0.0.1:${address.port}/`;
    await withHome(home, async () => {
      await request('a', 'open', [url]);
      assert.equal(await request('observer', 'sessions', []), 'a');
      const lock = JSON.parse(await readFile(path.join(home, 'daemon.lock'), 'utf8'));
      pid = lock.pid;

      await assert.rejects(
        request('a', 'export', [path.join(home, 'daemon.sock')]),
        /Export destination must be a regular file/,
      );
      assert.equal(await request('observer', 'sessions', []), 'a');
      assert.match(await request('a', 'html', []), /real-page-ok/);

      await assert.rejects(request('b', 'open', [url, '--wait-selector', '[invalid']));
      assert.ok((await request('observer', 'sessions', [])).split('\n').includes('b'));
      assert.match(await request('b', 'html', []), /real-page-ok/);

      assert.equal(await request('observer', 'stop', []), '');
      await waitForPidGone(pid, 5000);
    });
  } finally {
    if (typeof pid === 'number' && isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Best-effort test cleanup.
      }
      await waitForPidGone(pid, 2000).catch(() => {});
    }
    if (server.listening) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    await rm(home, { recursive: true, force: true });
  }
});

test('differently cased session names keep distinct persisted cookie state', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lpx-case-'));
  const home = path.join(root, 'home');
  const upperImport = path.join(root, 'upper-import.json');
  const lowerImport = path.join(root, 'lower-import.json');
  const upperExport = path.join(root, 'upper-export.json');
  const lowerExport = path.join(root, 'lower-export.json');
  const cookieFile = (value) =>
    JSON.stringify([
      { name: 'sid', value, domain: 'example.com', path: '/', secure: false, httpOnly: false },
    ]);
  await writeFile(upperImport, cookieFile('upper-cookie'));
  await writeFile(lowerImport, cookieFile('lower-cookie'));
  let pid;
  try {
    await withHome(home, async () => {
      assert.equal(await request('Case', 'import', [upperImport]), '');
      assert.equal(await request('case', 'import', [lowerImport]), '');
      assert.equal(await request('Case', 'export', [upperExport]), '');
      assert.equal(await request('case', 'export', [lowerExport]), '');

      assert.equal(JSON.parse(await readFile(upperExport, 'utf8'))[0].value, 'upper-cookie');
      assert.equal(JSON.parse(await readFile(lowerExport, 'utf8'))[0].value, 'lower-cookie');

      const sessionsRoot = path.join(home, 'sessions');
      const entries = await readdir(sessionsRoot);
      assert.ok(entries.includes('~case'), entries.join(','));
      assert.ok(entries.includes('case'), entries.join(','));
      const upperPath = path.join(sessionsRoot, '~case', 'cookies.json');
      const lowerPath = path.join(sessionsRoot, 'case', 'cookies.json');
      assert.equal(await pathExists(upperPath), true);
      assert.equal(await pathExists(lowerPath), true);
      assert.notEqual(upperPath.toLowerCase(), lowerPath.toLowerCase());
      assert.equal(JSON.parse(await readFile(upperPath, 'utf8'))[0].value, 'upper-cookie');
      assert.equal(JSON.parse(await readFile(lowerPath, 'utf8'))[0].value, 'lower-cookie');

      const lock = JSON.parse(await readFile(path.join(home, 'daemon.lock'), 'utf8'));
      pid = lock.pid;
      assert.equal(await request('observer', 'stop', []), '');
      await waitForPidGone(pid, 5000);
    });
  } finally {
    if (typeof pid === 'number' && isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Best-effort test cleanup.
      }
      await waitForPidGone(pid, 2000).catch(() => {});
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('SIGTERM gracefully closes sessions and cleans up', async () => {
  const daemon = await startStubDaemon({ idleMs: 60000 });
  try {
    await withHome(daemon.home, async () => {
      assert.equal(await request('alpha', 'echo', ['a']), 'a');
      assert.equal(await request('observer', 'sessions', []), 'alpha');
      daemon.child.kill('SIGTERM');

      const code = await waitForChildExit(daemon.child, 5000);
      assert.equal(code, 0);
      const log = await readFile(daemon.logPath, 'utf8');
      assert.match(log, /close:alpha/);
      assert.equal(await pathExists(path.join(daemon.home, 'daemon.sock')), false);
      assert.equal(await pathExists(path.join(daemon.home, 'daemon.lock')), false);
    });
  } finally {
    await daemon.cleanup();
  }
});

test('concurrent client requests share one daemon startup', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'lpx-concurrent-'));
  let pid;
  try {
    await withHome(home, async () => {
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, index) => request(`s${index}`, 'sessions', [])),
      );
      assert.deepEqual(
        results,
        Array.from({ length: 12 }, () => ''),
      );

      const socketPath = path.join(home, 'daemon.sock');
      const lockPath = path.join(home, 'daemon.lock');
      assert.equal(await pathExists(socketPath), true);
      assert.equal(await pathExists(lockPath), true);
      const lock = JSON.parse(await readFile(lockPath, 'utf8'));
      assert.equal(typeof lock.pid, 'number');
      pid = lock.pid;
      assert.equal(isAlive(pid), true);

      await sleep(150);
      assert.equal(await request('observer', 'sessions', []), '');
      assert.equal(await request('observer', 'stop', []), '');
      await waitForPidGone(pid, 5000);
      assert.equal(await pathExists(socketPath), false);
      assert.equal(await pathExists(lockPath), false);
      assert.equal(await pathExists(path.join(home, 'daemon.start.lock')), false);
      await sleep(100);
      assert.equal(await pathExists(socketPath), false);
      assert.equal(await pathExists(lockPath), false);
    });
  } finally {
    if (typeof pid === 'number' && isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Best-effort test cleanup.
      }
      await waitForPidGone(pid, 2000).catch(() => {});
    }
    await rm(home, { recursive: true, force: true });
  }
});
