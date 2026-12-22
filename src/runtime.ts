import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { findBinary } from '@lightpanda/browser';

const COOKIE_FILE = 'cookies.json';
const MAX_STATE_BYTES = 1024 * 1024;
const MAX_STDIN_BYTES = 64 * 1024;
const MAX_MCP_LINE_CHARS = 16 * 1024 * 1024;
const PROTOCOL_VERSION = '2024-11-05';
const INIT_TIMEOUT_MS = 10_000;
const DEFAULT_CALL_TIMEOUT_MS = 35_000;
const MAX_CALL_TIMEOUT_MS = 120_000;
const CALL_TIMEOUT_GRACE_MS = 1_000;
const CLOSE_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 1_000;

type Cookie = Record<string, unknown> & {
  name: string;
  value: string;
  domain: string;
  path: string;
};

type ExitResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
};

type PendingRequest = {
  id: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
};

type ChildState = {
  proc: ChildProcessWithoutNullStreams;
  tempJar: string;
  nextId: number;
  pending: PendingRequest | null;
  stdoutBuffer: string;
  decoder: StringDecoder;
  exited: boolean;
  exitResult: ExitResult | null;
  exitPromise: Promise<ExitResult>;
  closing: boolean;
  aborted: boolean;
};

type AtomicReservation = {
  file: string;
  dir: string;
  temp: string;
  handle: FileHandle | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrno(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requestLine(id: number, method: string, params: Record<string, unknown>): string {
  return `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
}

function assertStdinLimit(line: string): void {
  if (Buffer.byteLength(line, 'utf8') > MAX_STDIN_BYTES) {
    throw new Error('Lightpanda request exceeds the 64 KiB stdin limit');
  }
}

async function assertRegularExportDestination(file: string): Promise<void> {
  let info;
  try {
    info = await fsp.lstat(file);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return;
    throw error;
  }
  if (!info.isFile()) throw new Error('Export destination must be a regular file');
}

function validateCookieState(value: unknown): Cookie[] {
  if (!Array.isArray(value)) throw new Error('Cookie state must be a JSON array');

  return value.map((item, index) => {
    if (!isRecord(item)) throw new Error(`Cookie at index ${index} must be an object`);
    if (typeof item.name !== 'string' || item.name.length === 0) {
      throw new Error(`Cookie at index ${index} has an invalid name`);
    }
    if (typeof item.value !== 'string') {
      throw new Error(`Cookie at index ${index} has an invalid value`);
    }
    if (typeof item.domain !== 'string' || item.domain.length === 0) {
      throw new Error(`Cookie at index ${index} has an invalid domain`);
    }
    if (typeof item.path !== 'string' || item.path.length === 0) {
      throw new Error(`Cookie at index ${index} has an invalid path`);
    }
    if ('expires' in item && (typeof item.expires !== 'number' || !Number.isFinite(item.expires))) {
      throw new Error(`Cookie at index ${index} has an invalid expires`);
    }
    if ('httpOnly' in item && typeof item.httpOnly !== 'boolean') {
      throw new Error(`Cookie at index ${index} has an invalid httpOnly flag`);
    }
    if ('secure' in item && typeof item.secure !== 'boolean') {
      throw new Error(`Cookie at index ${index} has an invalid secure flag`);
    }
    if ('session' in item && typeof item.session !== 'boolean') {
      throw new Error(`Cookie at index ${index} has an invalid session flag`);
    }
    if ('sameSite' in item && item.sameSite !== null && typeof item.sameSite !== 'string') {
      throw new Error(`Cookie at index ${index} has an invalid sameSite value`);
    }
    return item as Cookie;
  });
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fsp.lstat(file);
    return true;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return false;
    throw error;
  }
}

async function readCookieFile(file: string, label: string): Promise<Cookie[]> {
  let info;
  try {
    info = await fsp.stat(file);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) throw new Error(`${label} does not exist`);
    throw error;
  }
  if (!info.isFile()) throw new Error(`${label} is not a regular file`);
  if (info.size > MAX_STATE_BYTES) throw new Error(`${label} exceeds the 1 MiB limit`);

  const raw = await fsp.readFile(file, 'utf8');
  if (Buffer.byteLength(raw, 'utf8') > MAX_STATE_BYTES) {
    throw new Error(`${label} exceeds the 1 MiB limit`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
  return validateCookieState(parsed);
}

async function syncDirectory(dir: string): Promise<void> {
  let handle;
  try {
    handle = await fsp.open(dir, 'r');
    await handle.sync();
  } catch {
    // Directory fsync is unavailable on some platforms.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function reserveAtomicFile(file: string, mode = 0o600): Promise<AtomicReservation> {
  const dir = path.dirname(file);
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  const handle = await fsp.open(temp, 'wx', mode);
  return { file, dir, temp, handle };
}

async function cleanupAtomicFile(reservation: AtomicReservation): Promise<void> {
  const handle = reservation.handle;
  reservation.handle = null;
  await handle?.close().catch(() => undefined);
  await removeFile(reservation.temp);
}

async function commitAtomicFile(reservation: AtomicReservation, data: string, mode = 0o600): Promise<void> {
  const handle = reservation.handle;
  if (handle === null) throw new Error('Atomic output reservation is already closed');
  reservation.handle = null;
  try {
    await handle.writeFile(data, 'utf8');
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close().catch(() => undefined);
  }
  await fsp.rename(reservation.temp, reservation.file);
  await syncDirectory(reservation.dir);
}

async function atomicWriteFile(file: string, data: string, mode = 0o600): Promise<void> {
  const reservation = await reserveAtomicFile(file, mode);
  try {
    await commitAtomicFile(reservation, data, mode);
  } catch (error) {
    await cleanupAtomicFile(reservation).catch(() => undefined);
    throw error;
  }
}

async function removeFile(file: string): Promise<void> {
  await fsp.unlink(file).catch((error: unknown) => {
    if (!isErrno(error, 'ENOENT')) throw error;
  });
}

function waitForExit(child: ChildState, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, timeoutMs);
    timer.unref();
    child.exitPromise.then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * One isolated Lightpanda MCP session backed by a private directory.
 *
 * A browser process starts lazily on the first call and owns one page. Cookies
 * are loaded from the directory on start and flushed through a fresh temporary
 * jar on close.
 */
export class Runtime {
  private readonly dir: string;
  private readonly cookieFile: string;
  private child: ChildState | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(dir: string) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
      throw new Error('Session directory must be an absolute path');
    }
    const resolved = path.resolve(dir);
    mkdirSync(resolved, { recursive: true, mode: 0o700 });
    if (!statSync(resolved).isDirectory()) throw new Error('Session path must be a directory');
    chmodSync(resolved, 0o700);
    this.dir = resolved;
    this.cookieFile = path.join(resolved, COOKIE_FILE);
  }

  /** Whether a browser child is currently running for this session. */
  get active(): boolean {
    return this.child !== null && !this.child.exited;
  }

  /**
   * Invoke one MCP tool. The browser process and page start lazily.
   *
   * Tool failures, transport failures, timeouts, and process death reject this
   * call. A failed call is never replayed automatically. Requests whose
   * serialized UTF-8 JSON-RPC line exceeds 64 KiB reject before writing.
   */
  call(tool: string, args: object = {}): Promise<string> {
    if (typeof tool !== 'string' || tool.length === 0) {
      return Promise.reject(new Error('Tool name must be a non-empty string'));
    }
    if (!isRecord(args)) {
      return Promise.reject(new Error('Tool arguments must be an object'));
    }
    return this.runExclusive(async () => {
      const child = await this.ensureChild();
      return this.callTool(child, tool, args);
    });
  }

  /**
   * Flush cookies and stop the browser process. A later call reopens it.
   */
  close(): Promise<void> {
    return this.runExclusive(() => this.closeLocked());
  }

  /**
   * Validate a CDP cookie JSON array from `file`, close any live browser
   * process, then replace the stored cookies. An invalid file leaves the live
   * page and stored cookies unchanged.
   */
  importState(file: string): Promise<void> {
    if (typeof file !== 'string' || file.length === 0) {
      return Promise.reject(new Error('Import path must be a non-empty string'));
    }
    return this.runExclusive(async () => {
      const cookies = await readCookieFile(file, 'Imported cookie state');
      await this.closeLocked();
      await this.writeInternalCookies(cookies);
    });
  }

  /**
   * Close any live browser process, ending its current page, then export the
   * flushed cookie state to `file`. A missing destination or regular file is
   * accepted; symlinks and special files are refused before closing. A private
   * temporary output is reserved before closing, so missing or unwritable
   * parents leave the live page running.
   */
  exportState(file: string): Promise<void> {
    if (typeof file !== 'string' || file.length === 0) {
      return Promise.reject(new Error('Export path must be a non-empty string'));
    }
    return this.runExclusive(async () => {
      await assertRegularExportDestination(file);
      const reservation = await reserveAtomicFile(file, 0o600);
      try {
        await this.closeLocked();
        const cookies = (await this.readInternalCookies()) ?? [];
        await assertRegularExportDestination(file);
        await commitAtomicFile(reservation, JSON.stringify(cookies), 0o600);
      } catch (error) {
        await cleanupAtomicFile(reservation).catch(() => undefined);
        throw error;
      }
    });
  }

  /**
   * Close any live browser process and replace the stored cookies with `[]`.
   */
  clear(): Promise<void> {
    return this.runExclusive(async () => {
      await this.closeLocked();
      await this.writeInternalCookies([]);
    });
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return (async () => {
      await previous;
      try {
        return await operation();
      } finally {
        release();
      }
    })();
  }

  private async readInternalCookies(): Promise<Cookie[] | null> {
    if (!(await pathExists(this.cookieFile))) return null;
    return readCookieFile(this.cookieFile, 'Stored cookie state');
  }

  private async writeInternalCookies(cookies: Cookie[]): Promise<void> {
    const data = JSON.stringify(cookies);
    if (Buffer.byteLength(data, 'utf8') > MAX_STATE_BYTES) {
      throw new Error('Cookie state exceeds the 1 MiB limit');
    }
    await atomicWriteFile(this.cookieFile, data, 0o600);
  }

  private async ensureChild(): Promise<ChildState> {
    if (this.child !== null && !this.child.exited) return this.child;
    return this.startChild();
  }

  private async startChild(): Promise<ChildState> {
    const cookies = (await this.readInternalCookies()) ?? [];
    const binary = findBinary();
    const tempJar = path.join(this.dir, `.cookies-${process.pid}-${randomBytes(8).toString('hex')}.jar`);
    await fsp.writeFile(tempJar, '', { flag: 'wx', mode: 0o600 });

    const args = ['mcp'];
    if (cookies.length > 0) args.push('--cookie', this.cookieFile);
    args.push('--cookie-jar', tempJar);

    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      await removeFile(tempJar);
      throw error;
    }

    const decoder = new StringDecoder('utf8');
    let resolveExit!: (result: ExitResult) => void;
    const exitPromise = new Promise<ExitResult>((resolve) => {
      resolveExit = resolve;
    });

    const child: ChildState = {
      proc,
      tempJar,
      nextId: 0,
      pending: null,
      stdoutBuffer: '',
      decoder,
      exited: false,
      exitResult: null,
      exitPromise,
      closing: false,
      aborted: false,
    };

    proc.stderr.resume();
    proc.stdin.on('error', () => undefined);
    proc.stdout.on('data', (chunk: Buffer) => this.onStdout(child, chunk));
    proc.once('error', (error) => {
      if (child.aborted) return;
      child.aborted = true;
      this.rejectPending(child, new Error(`Lightpanda process error: ${error.message}`));
      if (this.child === child) this.child = null;
      void removeFile(child.tempJar).catch(() => undefined);
    });
    proc.once('exit', (code, signal) => {
      child.exited = true;
      child.exitResult = { code, signal };
      resolveExit(child.exitResult);
      if (child.closing) return;
      if (!child.aborted) {
        this.rejectPending(child, new Error(`Lightpanda process exited (code ${code}, signal ${signal})`));
      }
      if (this.child === child) this.child = null;
      void removeFile(child.tempJar).catch(() => undefined);
    });

    this.child = child;
    try {
      await this.request(child, 'initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'lpx-runtime', version: '1.0.0' },
      }, INIT_TIMEOUT_MS);
      this.notify(child, 'notifications/initialized');
      return child;
    } catch (error) {
      this.abortChild(child, error instanceof Error ? error : new Error(errorMessage(error)));
      await removeFile(tempJar).catch(() => undefined);
      throw error;
    }
  }

  private onStdout(child: ChildState, chunk: Buffer): void {
    child.stdoutBuffer += child.decoder.write(chunk);
    if (child.stdoutBuffer.length > MAX_MCP_LINE_CHARS) {
      this.abortChild(child, new Error('Lightpanda response exceeded the maximum line size'));
      return;
    }

    let newline = child.stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = child.stdoutBuffer.slice(0, newline).trim();
      child.stdoutBuffer = child.stdoutBuffer.slice(newline + 1);
      if (line.length > 0) this.onMessage(child, line);
      newline = child.stdoutBuffer.indexOf('\n');
    }
  }

  private onMessage(child: ChildState, line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.abortChild(child, new Error('Lightpanda sent an invalid JSON-RPC message'));
      return;
    }
    if (!isRecord(message)) return;
    if (typeof message.id !== 'number') return;

    const pending = child.pending;
    if (pending === null || pending.id !== message.id) return;
    child.pending = null;
    clearTimeout(pending.timer);

    if ('error' in message) {
      const rpcError = message.error;
      const detail = isRecord(rpcError) && typeof rpcError.message === 'string'
        ? rpcError.message
        : 'request failed';
      pending.reject(new Error(`Lightpanda RPC error: ${detail}`));
      return;
    }
    pending.resolve(message.result);
  }

  private request(child: ChildState, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (child.exited || child.aborted) {
      return Promise.reject(new Error('Lightpanda process is not running'));
    }

    const id = ++child.nextId;
    let line: string;
    try {
      line = requestLine(id, method, params);
      assertStdinLimit(line);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = child.pending;
        if (pending === null || pending.id !== id) return;
        child.pending = null;
        const error = new Error(`Lightpanda ${method} timed out after ${timeoutMs} ms`);
        pending.reject(error);
        this.abortChild(child, error);
      }, timeoutMs);

      child.pending = { id, resolve, reject, timer, method };
      child.proc.stdin.write(line, (error) => {
        if (!error) return;
        const pending = child.pending;
        if (pending === null || pending.id !== id) return;
        child.pending = null;
        clearTimeout(pending.timer);
        const failure = new Error('Failed to write to Lightpanda process');
        pending.reject(failure);
        this.abortChild(child, failure);
      });
    });
  }

  private notify(child: ChildState, method: string): void {
    if (child.exited || child.aborted) return;
    const line = `${JSON.stringify({ jsonrpc: '2.0', method })}\n`;
    try {
      assertStdinLimit(line);
    } catch (error) {
      this.abortChild(child, error instanceof Error ? error : new Error(errorMessage(error)));
      return;
    }
    child.proc.stdin.write(line, (error) => {
      if (error) this.abortChild(child, new Error('Failed to write to Lightpanda process'));
    });
  }

  private async callTool(child: ChildState, tool: string, args: object): Promise<string> {
    const requestedTimeout = (args as Record<string, unknown>).timeout;
    const timeoutMs = typeof requestedTimeout === 'number' && Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.min(MAX_CALL_TIMEOUT_MS, Math.max(1_000, requestedTimeout + CALL_TIMEOUT_GRACE_MS))
      : DEFAULT_CALL_TIMEOUT_MS;

    const result = await this.request(child, 'tools/call', { name: tool, arguments: args }, timeoutMs);
    if (!isRecord(result)) throw new Error('Lightpanda returned an invalid tool result');

    const content = Array.isArray(result.content) ? result.content : [];
    const text = content
      .filter((item): item is Record<string, unknown> => isRecord(item) && item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text as string)
      .join('\n');

    if (result.isError === true) throw new Error(text.length > 0 ? text : `${tool} failed`);
    return text;
  }

  private rejectPending(child: ChildState, error: Error): void {
    const pending = child.pending;
    child.pending = null;
    if (pending === null) return;
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private abortChild(child: ChildState, error: Error): void {
    if (child.aborted) return;
    child.aborted = true;
    this.rejectPending(child, error);
    if (this.child === child) this.child = null;
    if (child.exited) {
      void removeFile(child.tempJar).catch(() => undefined);
      return;
    }

    child.proc.kill('SIGTERM');
    const killTimer = setTimeout(() => {
      if (!child.exited) child.proc.kill('SIGKILL');
    }, KILL_GRACE_MS);
    killTimer.unref();
    void child.exitPromise.then(() => {
      clearTimeout(killTimer);
      void removeFile(child.tempJar).catch(() => undefined);
    });
  }

  private async closeLocked(): Promise<void> {
    const child = this.child;
    if (child === null) return;
    this.child = null;
    child.closing = true;

    if (!child.exited) {
      try {
        child.proc.stdin.end();
      } catch {
        // The exit handler still reports process death.
      }
      const exited = await waitForExit(child, CLOSE_TIMEOUT_MS);
      if (!exited) {
        child.proc.kill('SIGTERM');
        const terminated = await waitForExit(child, KILL_GRACE_MS);
        if (!terminated) {
          child.proc.kill('SIGKILL');
          await waitForExit(child, KILL_GRACE_MS);
        }
        child.aborted = true;
      }
    }

    if (!child.exited) {
      await removeFile(child.tempJar).catch(() => undefined);
      throw new Error('Lightpanda process did not exit while closing');
    }

    const exit = child.exitResult;
    if (child.aborted || exit === null || exit.code !== 0 || exit.signal !== null) {
      await removeFile(child.tempJar).catch(() => undefined);
      throw new Error(`Lightpanda exited abnormally (code ${exit?.code ?? 'none'}, signal ${exit?.signal ?? 'none'})`);
    }

    try {
      await fsp.chmod(child.tempJar, 0o600).catch(() => undefined);
      const cookies = await readCookieFile(child.tempJar, 'Temporary cookie jar');
      await this.writeInternalCookies(cookies);
    } finally {
      await removeFile(child.tempJar).catch(() => undefined);
    }
  }
}
