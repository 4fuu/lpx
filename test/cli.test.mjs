import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { chmod, copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const STUB_CLIENT = `import { appendFileSync } from 'node:fs';

export async function request(session, op, args) {
  const log = process.env.LPX_TEST_LOG;
  if (log) appendFileSync(log, JSON.stringify({ session, op, args }) + '\\n', 'utf8');
  const error = process.env.LPX_TEST_ERROR;
  if (error) throw new Error(error);
  const size = process.env.LPX_TEST_SIZE;
  if (size) return 'x'.repeat(Number(size));
  return process.env.LPX_TEST_RESULT ?? '';
}
`;

const FAKE_BINARY = `#!/usr/bin/env node
import { readFileSync, writeSync } from 'node:fs';

const input = readFileSync(0, 'utf8');
const payload = JSON.stringify({ args: process.argv.slice(2), stdin: input });
writeSync(1, payload);
writeSync(2, 'fake-native-stderr\\n');
if (process.env.FAKE_SIGNAL) {
  process.kill(process.pid, process.env.FAKE_SIGNAL);
  setTimeout(() => process.exit(99), 100);
} else {
  process.exit(Number(process.env.FAKE_EXIT ?? '0'));
}
`;

let tempDir;
let cliPath;
let fakeBinaryPath;
let logCounter = 0;

before(async () => {
  tempDir = await mkdtemp(path.join(repoRoot, '.lpx-test-'));
  const distDir = path.join(repoRoot, 'dist');
  for (const entry of await readdir(distDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.js')) {
      await copyFile(path.join(distDir, entry.name), path.join(tempDir, entry.name));
    }
  }
  await writeFile(path.join(tempDir, 'client.js'), STUB_CLIENT, 'utf8');
  cliPath = path.join(tempDir, 'cli.js');
  fakeBinaryPath = path.join(tempDir, 'fake-lightpanda.mjs');
  await writeFile(fakeBinaryPath, FAKE_BINARY, 'utf8');
  await chmod(fakeBinaryPath, 0o755);
});

after(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

function baseEnv(env = {}) {
  return {
    ...process.env,
    LPX_HOME: path.join(tempDir, 'home'),
    LIGHTPANDA_EXECUTABLE_PATH: path.join(tempDir, 'missing-lightpanda'),
    LPX_TEST_LOG: '',
    LPX_TEST_RESULT: '',
    LPX_TEST_ERROR: '',
    LPX_TEST_SIZE: '',
    FAKE_EXIT: '0',
    FAKE_SIGNAL: '',
    ...env,
  };
}

function runCli(args, options = {}) {
  const { env = {}, input = '', cwd = tempDir } = options;
  logCounter += 1;
  const logFile = path.join(tempDir, `requests-${logCounter}.log`);
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env: baseEnv({ LPX_TEST_LOG: logFile, ...env }),
    input,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  let requests = [];
  try {
    const raw = readFileSync(logFile, 'utf8').trim();
    if (raw) requests = raw.split('\n').map((line) => JSON.parse(line));
  } catch {
    requests = [];
  }
  return { ...result, requests };
}

function assertUsage(result) {
  assert.equal(result.status, 2, `expected exit 2, stderr: ${result.stderr}`);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, '');
  assert.ok(result.stderr.startsWith('lpx: '));
  assert.ok(result.stderr.includes("Run 'lpx --help' for usage."));
  assert.equal(result.requests.length, 0, 'usage errors must not contact the daemon');
}

test('root help is concise, offline, and covers the CLI surface', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.equal(result.requests.length, 0);
  const help = result.stdout;
  assert.match(help, /^[\x00-\x7f]*$/);

  const lineCount = help.trimEnd().split('\n').length;
  assert.ok(lineCount <= 120, `help has ${lineCount} lines`);

  const terms = [
    '--session', '--wait-selector', '--json', '--stdin', '--format text|markdown|html',
    'open', 'read', 'html', 'markdown', 'snapshot', 'click', 'fill', 'press', 'scroll', 'wait', 'back',
    'close', 'session list', 'session close', 'stop', 'state import', 'state export', 'state clear',
    'bodyText', 'authors', 'publishedAt', 'isArticle', 'NO_PAGE', 'NO_HISTORY', 'TIMEOUT', 'HTTP_ERROR',
    'NavigationTimeout', 'NodeNotFound', 'html exceeds the 10 MB limit', 'new navigation',
    'missing export parent', 'write failures', '64 KiB', '10 MiB', '1 MiB', 'LPX_HOME', '~/.lpx',
    'private mode', '15 minutes', 'LPX_IDLE_MS', '107 bytes', '103',
    'Unix socket path is too long', 'localStorage', 'networkidle',
    'findBinary()', 'lpx help <native-command>', 'lpx native help <command>', 'fetch', 'serve',
    'mcp', 'agent', 'run', 'version', 'completion', '--no-llm', 'WORKFLOWS', '$LPX_SECRET',
    '$HOME/.lpx/work-cookies.json', '--session work state', 'internal LPX', 'overwrites',
    'non-exported', 'inspect',
  ];
  for (const term of terms) {
    assert.ok(help.includes(term), `help is missing: ${term}`);
  }
  assert.ok(!help.includes('/tmp/'), 'cookie examples should avoid /tmp');

  for (const args of [['-h'], ['help'], ['open', '--help'], ['--session', 'work', 'read', '--help']]) {
    const alias = runCli(args);
    assert.equal(alias.status, 0);
    assert.equal(alias.stdout, help);
    assert.equal(alias.requests.length, 0);
  }
});

test('invalid usage exits 2 before contacting the daemon', () => {
  const cases = [
    [], ['bogus'], ['--bogus'], ['constructor'], ['toString'],
    ['--session'], ['--session', 'bad!name', 'read'],
    ['--session=bad!name', 'read'], ['--session', 'a', '--session', 'b', 'read'],
    ['open'], ['open', 'not-a-url'], ['open', 'ftp://example.com'],
    ['open', 'https://example.com', 'extra'], ['open', 'https://example.com', '--wait-selector'],
    ['open', 'https://example.com', '--wait-selector', '--json'],
    ['open', 'https://example.com', '--bogus'],
    ['read', 'https://example.com', 'extra'], ['read', '--json', '--json'],
    ['read', '--wait-selector'], ['read', '--stdin'], ['read', '--session', 'work'],
    ['read', '--format'], ['read', '--format', 'yaml'], ['read', '--format', 'text', '--format', 'html'],
    ['html', 'extra'], ['markdown', '--json'], ['snapshot', 'extra'],
    ['click'], ['click', '@0'], ['click', '@abc'], ['click', '@99999999999999999999'], ['click', 'a', 'b'],
    ['fill', '#x'], ['fill', '#x', 'secret-value', '--stdin'],
    ['fill', '#x', '--unknown', 'secret-value'], ['fill', '#x', '--stdin', '--stdin'],
    ['press'], ['press', ''], ['press', 'a', 'b'],
    ['scroll'], ['scroll', 'left'], ['wait'], ['wait', ''],
    ['back', 'extra'], ['close', 'extra'], ['stop', 'extra'],
    ['session'], ['session', 'bogus'], ['session', 'close'], ['session', 'close', 'bad!name'],
    ['session', 'list', 'extra'],
    ['state'], ['state', 'bogus'], ['state', 'import'], ['state', 'import', ''],
    ['state', 'export', 'a', 'b'], ['state', 'clear', 'extra'],
  ];
  for (const args of cases) {
    const result = runCli(args);
    assertUsage(result);
    if (args.includes('secret-value')) {
      assert.ok(!result.stderr.includes('secret-value'), 'fill value leaked in usage error');
    }
  }
});

test('page and management commands map to daemon ops and args', () => {
  const stateImport = path.resolve(tempDir, 'relative/cookies.json');
  const stateExport = path.resolve(tempDir, 'relative/out.json');
  const cases = [
    { args: ['open', 'https://example.com'], expected: { session: 'default', op: 'open', args: ['https://example.com'] } },
    { args: ['open', 'https://example.com', '--wait-selector', '#main'], expected: { session: 'default', op: 'open', args: ['https://example.com', '--wait-selector', '#main'] } },
    { args: ['read'], expected: { session: 'default', op: 'read', args: [] } },
    { args: ['read', 'https://example.com'], expected: { session: 'default', op: 'read', args: ['https://example.com'] } },
    { args: ['read', '--json'], expected: { session: 'default', op: 'read', args: ['--json'] } },
    { args: ['read', '--format', 'markdown'], expected: { session: 'default', op: 'read', args: ['--format', 'markdown'] } },
    { args: ['read', '--json', '--format', 'html', 'https://example.com'], expected: { session: 'default', op: 'read', args: ['https://example.com', '--json', '--format', 'html'] } },
    { args: ['read', 'https://example.com', '--wait-selector', '#done'], expected: { session: 'default', op: 'read', args: ['https://example.com', '--wait-selector', '#done'] } },
    { args: ['read', '--json', 'https://example.com', '--wait-selector', '#done'], expected: { session: 'default', op: 'read', args: ['https://example.com', '--json', '--wait-selector', '#done'] } },
    { args: ['--session', 'work', 'read'], expected: { session: 'work', op: 'read', args: [] } },
    { args: ['--session=work', 'open', 'https://example.com'], expected: { session: 'work', op: 'open', args: ['https://example.com'] } },
    { args: ['html'], expected: { session: 'default', op: 'html', args: [] } },
    { args: ['markdown'], expected: { session: 'default', op: 'markdown', args: [] } },
    { args: ['snapshot'], expected: { session: 'default', op: 'snapshot', args: [] } },
    { args: ['click', '#next'], expected: { session: 'default', op: 'click', args: ['#next'] } },
    { args: ['click', '@12'], expected: { session: 'default', op: 'click', args: ['@12'] } },
    { args: ['fill', '#search', 'hello', 'world'], expected: { session: 'default', op: 'fill', args: ['#search', 'hello world'] } },
    { args: ['fill', '@4', 'value with spaces'], expected: { session: 'default', op: 'fill', args: ['@4', 'value with spaces'] } },
    { args: ['fill', '#dash', '--', '--literal'], expected: { session: 'default', op: 'fill', args: ['#dash', '--literal'] } },
    { args: ['press', 'Enter'], expected: { session: 'default', op: 'press', args: ['Enter'] } },
    { args: ['scroll', 'up'], expected: { session: 'default', op: 'scroll', args: ['up'] } },
    { args: ['scroll', 'down'], expected: { session: 'default', op: 'scroll', args: ['down'] } },
    { args: ['wait', '#ready'], expected: { session: 'default', op: 'wait', args: ['#ready'] } },
    { args: ['back'], expected: { session: 'default', op: 'back', args: [] } },
    { args: ['close'], expected: { session: 'default', op: 'close', args: [] } },
    { args: ['session', 'list'], expected: { session: 'default', op: 'sessions', args: [] } },
    { args: ['--session', 'other', 'session', 'list'], expected: { session: 'other', op: 'sessions', args: [] } },
    { args: ['session', 'close', 'work'], expected: { session: 'work', op: 'close', args: [] } },
    { args: ['stop'], expected: { session: 'default', op: 'stop', args: [] } },
    { args: ['state', 'import', 'relative/cookies.json'], expected: { session: 'default', op: 'import', args: [stateImport] } },
    { args: ['state', 'export', 'relative/out.json'], expected: { session: 'default', op: 'export', args: [stateExport] } },
    { args: ['state', 'clear'], expected: { session: 'default', op: 'clear', args: [] } },
  ];
  for (const item of cases) {
    const result = runCli(item.args, { env: { LPX_TEST_RESULT: 'ok' } });
    assert.equal(result.status, 0, `${item.args.join(' ')} failed: ${result.stderr}`);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, 'ok\n');
    assert.deepEqual(result.requests, [item.expected]);
  }
});

test('fill --stdin reads exact stdin text and passes it as TEXT', () => {
  const result = runCli(['fill', '#password', '--stdin'], {
    input: 's3cret\n',
    env: { LPX_TEST_RESULT: 'filled' },
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'filled\n');
  assert.deepEqual(result.requests, [
    { session: 'default', op: 'fill', args: ['#password', 's3cret\n'] },
  ]);

  const reversed = runCli(['fill', '--stdin', '@7'], {
    input: 'token',
    env: { LPX_TEST_RESULT: 'filled' },
  });
  assert.equal(reversed.status, 0);
  assert.deepEqual(reversed.requests, [
    { session: 'default', op: 'fill', args: ['@7', 'token'] },
  ]);

  const usage = runCli(['fill', '#password', 'visible-secret', '--stdin'], { input: 's3cret\n' });
  assertUsage(usage);
  assert.ok(!usage.stderr.includes('visible-secret'));
  assert.ok(!usage.stderr.includes('s3cret'));
});

test('fill --stdin is bounded before contacting the daemon', () => {
  const result = runCli(['fill', '#x', '--stdin'], { input: 'a'.repeat(64 * 1024 + 1) });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /64 KiB|stdin/i);
  assert.equal(result.requests.length, 0);
});

test('writes one trailing newline, prints nothing for empty results, and handles EPIPE', async () => {
  const noNewline = runCli(['read'], { env: { LPX_TEST_RESULT: 'line1\nline2' } });
  assert.equal(noNewline.status, 0);
  assert.equal(noNewline.stdout, 'line1\nline2\n');

  const withNewline = runCli(['read'], { env: { LPX_TEST_RESULT: 'line1\n' } });
  assert.equal(withNewline.status, 0);
  assert.equal(withNewline.stdout, 'line1\n');

  const empty = runCli(['close'], { env: { LPX_TEST_RESULT: '' } });
  assert.equal(empty.status, 0);
  assert.equal(empty.stdout, '');

  logCounter += 1;
  const child = spawn(process.execPath, [cliPath, 'html'], {
    cwd: tempDir,
    env: baseEnv({
      LPX_TEST_LOG: path.join(tempDir, `requests-${logCounter}.log`),
      LPX_TEST_SIZE: String(4 * 1024 * 1024),
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.destroy();
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal(stderr, '');
});

test('daemon request errors exit 1 with stderr only and redact fill values', () => {
  const result = runCli(['read'], { env: { LPX_TEST_ERROR: 'NO_PAGE: no page is loaded; run open first' } });
  assert.equal(result.status, 1);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'lpx: NO_PAGE: no page is loaded; run open first\n');
  assert.equal(result.requests.length, 1);

  const fillError = runCli(['fill', '#password', '--stdin'], {
    input: 's3cret',
    env: { LPX_TEST_ERROR: 'fill failed for #password with s3cret' },
  });
  assert.equal(fillError.status, 1);
  assert.equal(fillError.stdout, '');
  assert.equal(fillError.stderr, 'lpx: fill failed for [redacted] with [redacted]\n');
  assert.equal(fillError.requests.length, 1);
});

test('native passthrough preserves args, stdio, status, and avoids the LPX client', () => {
  const cases = [
    { args: ['fetch', 'https://example.com', '--dump', 'markdown'], native: ['fetch', 'https://example.com', '--dump', 'markdown'] },
    { args: ['fetch', '--help'], native: ['fetch', '--help'] },
    { args: ['serve', '--port', '9222'], native: ['serve', '--port', '9222'] },
    { args: ['mcp'], native: ['mcp'] },
    { args: ['agent'], native: ['agent'] },
    { args: ['run', 'script.txt'], native: ['run', 'script.txt'] },
    { args: ['version'], native: ['version'] },
    { args: ['completion', 'bash'], native: ['completion', 'bash'] },
    { args: ['help', 'fetch'], native: ['help', 'fetch'] },
    { args: ['native', 'help', 'serve'], native: ['help', 'serve'] },
    { args: ['native', 'fetch', '--help'], native: ['fetch', '--help'] },
    { args: ['native', '--help'], native: ['--help'] },
    { args: ['native'], native: [] },
  ];
  for (const item of cases) {
    const result = runCli(item.args, {
      input: 'stdin-payload',
      env: { LIGHTPANDA_EXECUTABLE_PATH: fakeBinaryPath },
    });
    assert.equal(result.status, 0, `${item.args.join(' ')} failed: ${result.stderr}`);
    assert.equal(result.signal, null);
    assert.equal(result.stderr, 'fake-native-stderr\n');
    assert.equal(result.stdout, JSON.stringify({ args: item.native, stdin: 'stdin-payload' }));
    assert.equal(result.requests.length, 0);
  }

  const nonzero = runCli(['version'], {
    input: 'x',
    env: { LIGHTPANDA_EXECUTABLE_PATH: fakeBinaryPath, FAKE_EXIT: '7' },
  });
  assert.equal(nonzero.status, 7);
  assert.equal(nonzero.signal, null);
  assert.equal(nonzero.stderr, 'fake-native-stderr\n');
  assert.equal(nonzero.stdout, JSON.stringify({ args: ['version'], stdin: 'x' }));
  assert.equal(nonzero.requests.length, 0);

  const signaled = runCli(['version'], {
    input: 'x',
    env: { LIGHTPANDA_EXECUTABLE_PATH: fakeBinaryPath, FAKE_SIGNAL: 'SIGTERM' },
  });
  assert.equal(signaled.status, null);
  assert.equal(signaled.signal, 'SIGTERM');
  assert.equal(signaled.stderr, 'fake-native-stderr\n');
  assert.equal(signaled.stdout, JSON.stringify({ args: ['version'], stdin: 'x' }));
  assert.equal(signaled.requests.length, 0);
});

test('missing native binary exits 1 without falling back to the daemon', () => {
  const result = runCli(['version'], {
    env: { LIGHTPANDA_EXECUTABLE_PATH: path.join(tempDir, 'missing-lightpanda') },
  });
  assert.equal(result.status, 1);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, '');
  assert.ok(result.stderr.startsWith('lpx: '));
  assert.match(result.stderr, /not found/i);
  assert.equal(result.requests.length, 0);
});
