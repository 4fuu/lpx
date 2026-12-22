import { spawn } from 'node:child_process';
import type { Stats } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_REQUEST_BYTES = 64 * 1024;
export const SESSION_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,48}$/;

const SOCKET_FILENAME = 'daemon.sock';
const LOCK_FILENAME = 'daemon.lock';
const SPAWN_LOCK_FILENAME = 'daemon.start.lock';
const MAX_SOCKET_PATH_BYTES = process.platform === 'darwin' ? 103 : 107;
const START_TIMEOUT_MS = 15_000;
const SOCKET_CONNECT_TIMEOUT_MS = 300;
const LOCK_RETRY_MS = 25;

type WireResponse = { ok: true; result: string } | { ok: false; error: string };

export class FrameTooLargeError extends Error {
  constructor() {
    super('request too large');
    this.name = 'FrameTooLargeError';
  }
}

export function resolveLpxHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['LPX_HOME'];
  return configured !== undefined && configured.length > 0
    ? path.resolve(configured)
    : path.join(homedir(), '.lpx');
}

export function daemonSocketPath(home: string): string {
  const socketPath = path.join(home, SOCKET_FILENAME);
  if (socketPath.includes('\0') || Buffer.byteLength(socketPath, 'utf8') > MAX_SOCKET_PATH_BYTES) {
    throw new Error('Unix socket path is too long');
  }
  return socketPath;
}

export function daemonLockPath(home: string): string {
  return path.join(home, LOCK_FILENAME);
}

export function daemonSpawnLockPath(home: string): string {
  return path.join(home, SPAWN_LOCK_FILENAME);
}

export function validateSessionName(name: unknown): string {
  if (typeof name !== 'string' || !SESSION_NAME_PATTERN.test(name)) throw new Error('invalid session name');
  return name;
}

export function validateOp(op: unknown): string {
  if (typeof op !== 'string' || op.length === 0) throw new Error('invalid op');
  return op;
}

export function validateArgs(args: unknown): string[] {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new Error('invalid args');
  return args as string[];
}

export function requireAbsolutePath(op: string, args: string[]): string {
  const value = args[0];
  if (typeof value !== 'string' || value.length === 0 || !path.isAbsolute(value)) {
    throw new Error(`${op} requires an absolute path`);
  }
  return value;
}

export function encodeFrame(payload: unknown): Buffer {
  const json = JSON.stringify(payload);
  if (typeof json !== 'string') throw new Error('invalid payload');
  const body = Buffer.from(json, 'utf8');
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

export function redactFillInputs(message: string, op: string, args: string[]): string {
  if (op !== 'fill') return message;
  let result = message;
  for (const value of args.filter((arg) => arg.length > 0).sort((a, b) => b.length - a.length)) {
    if (result.includes(value)) result = result.split(value).join('[redacted]');
  }
  return result;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.length > 0 ? error.message : error.name;
  return typeof error === 'string' ? error : 'unknown error';
}

export function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function lstatIfExists(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null;
    throw error;
  }
}

function validatePrivateDirectory(info: Stats, label: string): void {
  if (info.isSymbolicLink()) throw new Error(`${label} must not be a symlink`);
  if (!info.isDirectory()) throw new Error(`${label} must be a directory`);
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new Error(`${label} must be owned by the current user`);
  }
  if ((info.mode & 0o077) !== 0) throw new Error(`${label} must not be accessible by group or others`);
  if ((info.mode & 0o700) !== 0o700) throw new Error(`${label} must be accessible by its owner`);
}

export async function ensurePrivateDir(dir: string, label: string): Promise<void> {
  let info = await lstatIfExists(dir);
  if (info === null) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    info = await lstatIfExists(dir);
    if (info === null) throw new Error(`${label} could not be created`);
  }
  validatePrivateDirectory(info, label);
}

export async function validatePrivateDirIfExists(dir: string, label: string): Promise<void> {
  const info = await lstatIfExists(dir);
  if (info !== null) validatePrivateDirectory(info, label);
}

export async function safeUnlink(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') throw error;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === 'EPERM';
  }
}

export async function tryAcquireLockFile(lockPath: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(lockPath, 'wx', 0o600);
  } catch (error) {
    if (errnoCode(error) === 'EEXIST') return false;
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  } catch (error) {
    await handle.close().catch(() => {});
    await safeUnlink(lockPath);
    throw error;
  }
  await handle.close().catch(() => {});
  return true;
}

export async function releaseLockFile(lockPath: string): Promise<void> {
  await safeUnlink(lockPath);
}

export async function breakStaleLockFile(lockPath: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch {
    return;
  }
  let pid: number | undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const candidate = (parsed as Record<string, unknown>)['pid'];
      if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) pid = candidate;
    }
  } catch {
    pid = undefined;
  }
  if (pid !== undefined && isProcessAlive(pid)) return;
  if (pid === undefined) {
    const info = await stat(lockPath).catch(() => undefined);
    if (info !== undefined && Date.now() - info.mtimeMs < 1_000) return;
  }
  await safeUnlink(lockPath);
}

function isInternalHomePath(home: string, target: string): boolean {
  const relative = path.relative(home.toLowerCase(), target.toLowerCase());
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return false;
  }
  const first = relative.split(path.sep)[0];
  return (
    first === 'sessions' ||
    first === SOCKET_FILENAME ||
    first === LOCK_FILENAME ||
    first === SPAWN_LOCK_FILENAME
  );
}

export async function assertSafeExportTarget(home: string, filePath: string): Promise<void> {
  const resolved = path.resolve(filePath);
  const info = await lstatIfExists(resolved);
  if (info !== null && !info.isFile()) throw new Error('Export destination must be a regular file');
  const resolvedHome = path.resolve(home);
  if (isInternalHomePath(resolvedHome, resolved)) {
    throw new Error('Export destination cannot be an internal LPX file');
  }
  const parent = path.dirname(resolved);
  let realParent: string | undefined;
  try {
    realParent = await realpath(parent);
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') throw error;
  }
  if (realParent !== undefined) {
    const realHome = await realpath(resolvedHome);
    if (isInternalHomePath(realHome, path.join(realParent, path.basename(resolved)))) {
      throw new Error('Export destination cannot be an internal LPX file');
    }
  }
}

export function connectUnixSocket(socketPath: string, timeoutMs: number): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = createConnection({ path: socketPath });
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (result: Socket | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
      if (result === null) socket.destroy();
      resolve(result);
    };
    const onConnect = (): void => finish(socket);
    const onError = (): void => finish(null);
    socket.on('error', () => {});
    timer = setTimeout(() => finish(null), timeoutMs);
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

export function connectExistingDaemonSocket(socketPath: string, timeoutMs: number): Promise<Socket | null> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: socketPath });
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
    };
    const onConnect = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      const code = errnoCode(error);
      if (code === 'ENOENT' || code === 'ECONNREFUSED') resolve(null);
      else reject(error);
    };
    socket.on('error', () => {});
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(new Error('timed out connecting to daemon'));
    }, timeoutMs);
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

export function writeFrame(socket: Socket, frame: Buffer, end = false): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return resolve();
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onError = (error: Error): void => finish(error);
    const onClose = (): void => finish(end ? undefined : new Error('connection closed'));
    socket.once('error', onError);
    socket.once('close', onClose);
    try {
      if (end) {
        socket.end(frame, () => finish());
      } else {
        socket.write(frame, (error?: Error | null) => finish(error ?? undefined));
      }
    } catch (error) {
      finish(error instanceof Error ? error : new Error(errorMessage(error)));
    }
  });
}

export function readFrame(socket: Socket, maxBytes?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return reject(new Error('connection closed'));
    const chunks: Buffer[] = [];
    let total = 0;
    let expected = -1;
    let settled = false;
    const cleanup = (): void => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      socket.removeListener('end', onEnd);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      if (settled) return;
      chunks.push(chunk);
      total += chunk.length;
      if (expected < 0 && total >= 4) {
        const first = chunks[0];
        const header = first !== undefined && first.length >= 4 ? first : Buffer.concat(chunks, total);
        expected = header.readUInt32BE(0);
        if (maxBytes !== undefined && expected > maxBytes) {
          fail(new FrameTooLargeError());
          return;
        }
      }
      if (expected >= 0 && total >= 4 + expected) {
        const text = Buffer.concat(chunks, total).subarray(4, 4 + expected).toString('utf8');
        settled = true;
        cleanup();
        resolve(text);
      }
    };
    const onError = (error: Error): void => fail(error);
    const onClose = (): void => fail(new Error('connection closed'));
    const onEnd = (): void => fail(new Error('connection ended'));
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.once('end', onEnd);
  });
}

export async function request(session: string, op: string, args: string[]): Promise<string> {
  const sessionName = validateSessionName(session);
  const operation = validateOp(op);
  const operationArgs = validateArgs(args);
  const exportPath = operation === 'export' ? requireAbsolutePath(operation, operationArgs) : undefined;
  if (operation === 'import') requireAbsolutePath(operation, operationArgs);
  const frame = encodeFrame({ v: 1, session: sessionName, op: operation, args: operationArgs });
  if (frame.length - 4 > MAX_REQUEST_BYTES) throw new Error('request too large');
  const home = resolveLpxHome();
  let socket: Socket;
  if (operation === 'stop') {
    await validatePrivateDirIfExists(home, 'LPX_HOME');
    const socketPath = daemonSocketPath(home);
    const existing = await connectExistingDaemonSocket(socketPath, SOCKET_CONNECT_TIMEOUT_MS);
    if (existing === null) return '';
    socket = existing;
  } else {
    const socketPath = daemonSocketPath(home);
    await ensurePrivateDir(home, 'LPX_HOME');
    await ensurePrivateDir(path.join(home, 'sessions'), 'Sessions directory');
    if (exportPath !== undefined) await assertSafeExportTarget(home, exportPath);
    socket = await connectOrStart(home, socketPath);
  }
  let responseText: string;
  try {
    const responsePromise = readFrame(socket);
    void responsePromise.catch(() => {});
    await writeFrame(socket, frame);
    responseText = await responsePromise;
  } catch (error) {
    socket.destroy();
    throw new Error(redactFillInputs(errorMessage(error), operation, operationArgs));
  }
  socket.destroy();
  let response: unknown;
  try {
    response = JSON.parse(responseText);
  } catch {
    throw new Error('invalid daemon response');
  }
  if (!isWireResponse(response)) throw new Error('invalid daemon response');
  if (response.ok) return response.result;
  const message = redactFillInputs(response.error, operation, operationArgs);
  throw new Error(message.length > 0 ? message : 'daemon request failed');
}

function isWireResponse(value: unknown): value is WireResponse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record['ok'] === true) return typeof record['result'] === 'string';
  if (record['ok'] === false) return typeof record['error'] === 'string';
  return false;
}

async function connectOrStart(home: string, socketPath: string): Promise<Socket> {
  const lockPath = daemonSpawnLockPath(home);
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (true) {
    const socket = await connectUnixSocket(socketPath, SOCKET_CONNECT_TIMEOUT_MS);
    if (socket !== null) return socket;
    if (Date.now() >= deadline) throw new Error('timed out starting daemon');
    if (await tryAcquireLockFile(lockPath)) {
      try {
        const raced = await connectUnixSocket(socketPath, SOCKET_CONNECT_TIMEOUT_MS);
        if (raced !== null) return raced;
        spawnDaemon(home);
        const readyDeadline = Date.now() + START_TIMEOUT_MS;
        while (true) {
          const ready = await connectUnixSocket(socketPath, SOCKET_CONNECT_TIMEOUT_MS);
          if (ready !== null) return ready;
          if (Date.now() >= readyDeadline) throw new Error('timed out starting daemon');
          await delay(LOCK_RETRY_MS);
        }
      } finally {
        await releaseLockFile(lockPath);
      }
    }
    await breakStaleLockFile(lockPath);
    await delay(LOCK_RETRY_MS);
  }
}

function spawnDaemon(home: string): void {
  const daemonPath = fileURLToPath(new URL('./daemon.js', import.meta.url));
  const child = spawn(process.execPath, [daemonPath], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, LPX_HOME: home },
  });
  child.on('error', () => {});
  child.unref();
}
