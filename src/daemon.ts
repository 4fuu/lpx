import { realpathSync } from 'node:fs';
import { chmod, mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_REQUEST_BYTES = 64 * 1024;
export const SESSION_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,48}$/;

const SOCKET_FILENAME = 'daemon.sock';
const LOCK_FILENAME = 'daemon.lock';
const DEFAULT_IDLE_MS = 15 * 60 * 1000;
const START_TIMEOUT_MS = 15_000;
const LOCK_RETRY_MS = 25;
const SOCKET_CONNECT_TIMEOUT_MS = 250;
const SHUTDOWN_SOCKET_WAIT_MS = 1_000;
const SHUTDOWN_SOCKET_FINAL_WAIT_MS = 200;

interface RuntimeLike {
  call(tool: string, args?: object): Promise<string>;
  close(): Promise<void>;
  importState(filePath: string): Promise<void>;
  exportState(filePath: string): Promise<void>;
  clear(): Promise<void>;
}

interface SessionState {
  name: string;
  dir: string;
  runtime: RuntimeLike | undefined;
  tail: Promise<void>;
  pending: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

interface ParsedRequest {
  session: string;
  op: string;
  args: string[];
}

type WireResponse =
  | { ok: true; result: string }
  | { ok: false; error: string };

export function resolveLpxHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['LPX_HOME'];
  if (configured !== undefined && configured.length > 0) {
    return path.resolve(configured);
  }
  return path.join(homedir(), '.lpx');
}

export function daemonSocketPath(home: string): string {
  return path.join(home, SOCKET_FILENAME);
}

export function validateSessionName(name: unknown): string {
  if (typeof name !== 'string' || !SESSION_NAME_PATTERN.test(name)) {
    throw new Error('invalid session name');
  }
  return name;
}

export function validateOp(op: unknown): string {
  if (typeof op !== 'string' || op.length === 0) {
    throw new Error('invalid op');
  }
  return op;
}

export function validateArgs(args: unknown): string[] {
  if (!Array.isArray(args)) {
    throw new Error('invalid args');
  }
  for (const arg of args) {
    if (typeof arg !== 'string') {
      throw new Error('invalid args');
    }
  }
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
  if (typeof json !== 'string') {
    throw new Error('invalid payload');
  }
  const body = Buffer.from(json, 'utf8');
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

export function redactFillInputs(message: string, op: string, args: string[]): string {
  if (op !== 'fill') {
    return message;
  }
  let result = message;
  const values = args
    .filter((value) => value.length > 0)
    .sort((left, right) => right.length - left.length);
  for (const value of values) {
    if (result.includes(value)) {
      result = result.split(value).join('[redacted]');
    }
  }
  return result;
}

export function connectUnixSocket(socketPath: string, timeoutMs: number): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = createConnection({ path: socketPath });
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (result: Socket | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
      if (result === null) {
        socket.destroy();
      }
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

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : error.name;
  }
  if (typeof error === 'string') {
    return error;
  }
  return 'unknown error';
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
}

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') {
      throw error;
    }
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === 'EPERM';
  }
}

async function breakStaleLock(lockPath: string): Promise<void> {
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
      if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) {
        pid = candidate;
      }
    }
  } catch {
    pid = undefined;
  }
  if (pid !== undefined && isProcessAlive(pid)) {
    return;
  }
  if (pid === undefined) {
    const info = await stat(lockPath).catch(() => undefined);
    if (info !== undefined && Date.now() - info.mtimeMs < 1_000) {
      return;
    }
  }
  await safeUnlink(lockPath).catch(() => {});
}

function resolveIdleTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env['LPX_IDLE_MS'];
  if (raw !== undefined && raw.length > 0) {
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) {
      return Math.floor(value);
    }
  }
  return DEFAULT_IDLE_MS;
}

const IDLE_TIMEOUT_MS = resolveIdleTimeoutMs(process.env);

function parseRequest(payload: string): ParsedRequest {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    throw new Error('invalid request');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('invalid request');
  }
  const record = value as Record<string, unknown>;
  if (record['v'] !== undefined && record['v'] !== 1) {
    throw new Error('unsupported protocol version');
  }
  return {
    session: validateSessionName(record['session']),
    op: validateOp(record['op']),
    args: validateArgs(record['args']),
  };
}

function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      resolve();
    }, timeoutMs);
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    void promise.then(finish, finish);
  });
}

class Daemon {
  private readonly home: string;
  private readonly socketPath: string;
  private readonly lockPath: string;
  private server: Server | undefined;
  private serverClosePromise: Promise<void> | undefined;
  private lockHeld = false;
  private sessions = new Map<string, SessionState>();
  private sockets = new Set<Socket>();
  private stopping = false;
  private shutdownPromise: Promise<void> | undefined;
  private activeRequests = 0;
  private activeOps = 0;
  private drainWaiters: Array<() => void> = [];
  private daemonIdleTimer: ReturnType<typeof setTimeout> | undefined;
  private cleaned = false;

  constructor(home: string) {
    this.home = home;
    this.socketPath = daemonSocketPath(home);
    this.lockPath = path.join(home, LOCK_FILENAME);
  }

  async start(): Promise<boolean> {
    await ensurePrivateDir(this.home);
    await ensurePrivateDir(path.join(this.home, 'sessions'));
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (true) {
      if (await this.canConnect()) {
        return false;
      }
      if (await this.tryAcquireLock()) {
        try {
          if (await this.canConnect()) {
            await this.releaseLock();
            return false;
          }
          await safeUnlink(this.socketPath);
          await this.listen();
          await chmod(this.socketPath, 0o600).catch(() => {});
          this.scheduleDaemonIdle();
          return true;
        } catch (error) {
          await this.releaseLock();
          throw error;
        }
      }
      await breakStaleLock(this.lockPath);
      if (Date.now() >= deadline) {
        throw new Error('timed out starting daemon');
      }
      await delay(LOCK_RETRY_MS);
    }
  }

  shutdown(stopSocket?: Socket): Promise<void> {
    if (this.shutdownPromise !== undefined) {
      return this.shutdownPromise;
    }
    this.stopping = true;
    this.clearDaemonIdleTimer();
    this.shutdownPromise = this.performShutdown(stopSocket);
    return this.shutdownPromise;
  }

  private async canConnect(): Promise<boolean> {
    const socket = await connectUnixSocket(this.socketPath, SOCKET_CONNECT_TIMEOUT_MS);
    if (socket === null) {
      return false;
    }
    socket.destroy();
    return true;
  }

  private async tryAcquireLock(): Promise<boolean> {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(this.lockPath, 'wx', 0o600);
    } catch (error) {
      if (errnoCode(error) === 'EEXIST') {
        return false;
      }
      throw error;
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    } catch (error) {
      await handle.close().catch(() => {});
      await safeUnlink(this.lockPath).catch(() => {});
      throw error;
    }
    await handle.close().catch(() => {});
    this.lockHeld = true;
    return true;
  }

  private async releaseLock(): Promise<void> {
    if (!this.lockHeld) {
      return;
    }
    this.lockHeld = false;
    await safeUnlink(this.lockPath).catch(() => {});
  }

  private async listen(): Promise<void> {
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      this.handleConnection(socket);
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.socketPath);
    });
    server.on('error', () => {});
    this.server = server;
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      this.sockets.delete(socket);
    });
    let chunks: Buffer[] = [];
    let total = 0;
    let expected = -1;
    let finished = false;
    const onData = (chunk: Buffer): void => {
      if (finished) {
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
      if (expected < 0 && total >= 4) {
        const first = chunks[0];
        const header = first !== undefined && first.length >= 4 ? first : Buffer.concat(chunks, total);
        expected = header.readUInt32BE(0);
        if (expected > MAX_REQUEST_BYTES) {
          finished = true;
          socket.removeListener('data', onData);
          void this.sendResponse(socket, { ok: false, error: 'request too large' }).catch(() => {});
          return;
        }
      }
      if (expected >= 0 && total >= 4 + expected) {
        finished = true;
        socket.removeListener('data', onData);
        const all = Buffer.concat(chunks, total);
        const payload = all.subarray(4, 4 + expected).toString('utf8');
        chunks = [];
        void this.processRequestPayload(socket, payload).catch(() => {});
      }
    };
    socket.on('data', onData);
    socket.on('end', () => {
      if (!finished) {
        finished = true;
        socket.removeListener('data', onData);
        socket.destroy();
      }
    });
  }

  private async processRequestPayload(socket: Socket, payload: string): Promise<void> {
    let request: ParsedRequest;
    try {
      request = parseRequest(payload);
    } catch (error) {
      await this.sendResponse(socket, { ok: false, error: errorMessage(error) });
      return;
    }
    this.touchDaemon();
    if (request.op === 'stop') {
      await this.handleStop(socket);
      return;
    }
    if (this.stopping) {
      await this.sendResponse(socket, { ok: false, error: 'daemon stopping' });
      return;
    }
    this.activeRequests++;
    try {
      const result = await this.dispatch(request);
      await this.sendResponse(socket, { ok: true, result });
    } catch (error) {
      await this.sendResponse(socket, {
        ok: false,
        error: redactFillInputs(errorMessage(error), request.op, request.args),
      });
    } finally {
      this.activeRequests--;
      if (!this.stopping) {
        this.touchDaemon();
      }
      this.notifyDrain();
    }
  }

  private async handleStop(socket: Socket): Promise<void> {
    if (this.stopping) {
      await this.sendResponse(socket, { ok: true, result: '' });
      return;
    }
    await this.shutdown(socket);
  }

  private async dispatch(request: ParsedRequest): Promise<string> {
    switch (request.op) {
      case 'sessions':
        return this.listSessions();
      case 'close':
        return this.closeSession(request.session);
      case 'import': {
        const filePath = requireAbsolutePath('import', request.args);
        return this.runSessionTask(request.session, async (state) => {
          const runtime = await this.getRuntime(state);
          await runtime.importState(filePath);
          return '';
        });
      }
      case 'export': {
        const filePath = requireAbsolutePath('export', request.args);
        return this.runSessionTask(request.session, async (state) => {
          const runtime = await this.getRuntime(state);
          await runtime.exportState(filePath);
          return '';
        });
      }
      case 'clear':
        return this.runSessionTask(request.session, async (state) => {
          const runtime = await this.getRuntime(state);
          await runtime.clear();
          return '';
        });
      default:
        return this.runSessionTask(request.session, async (state) => {
          const runtime = await this.getRuntime(state);
          const pageUrl = new URL('./page.js', import.meta.url).href;
          const pageModule = await import(pageUrl);
          if (typeof pageModule.runPage !== 'function') {
            throw new Error('page module missing runPage export');
          }
          const result: unknown = await pageModule.runPage(runtime, request.op, request.args);
          return typeof result === 'string' ? result : String(result ?? '');
        });
    }
  }

  private listSessions(): string {
    return [...this.sessions.values()]
      .filter((state) => state.runtime !== undefined || state.pending > 0)
      .map((state) => state.name)
      .sort()
      .join('\n');
  }

  private closeSession(name: string): Promise<string> {
    const state = this.sessions.get(name);
    if (state === undefined) {
      return Promise.resolve('');
    }
    return this.enqueueSession(
      state,
      async () => {
        const runtime = state.runtime;
        state.runtime = undefined;
        if (state.idleTimer !== undefined) {
          clearTimeout(state.idleTimer);
          state.idleTimer = undefined;
        }
        if (runtime !== undefined) {
          await runtime.close();
        }
        return '';
      },
      { touch: true },
    );
  }

  private runSessionTask(
    name: string,
    task: (state: SessionState) => Promise<string>,
  ): Promise<string> {
    if (this.stopping) {
      return Promise.reject(new Error('daemon stopping'));
    }
    let state = this.sessions.get(name);
    if (state === undefined) {
      state = this.createSession(name);
      this.sessions.set(name, state);
    }
    const sessionState = state;
    return this.enqueueSession(sessionState, () => task(sessionState), { touch: true });
  }

  private createSession(name: string): SessionState {
    return {
      name,
      dir: path.join(this.home, 'sessions', name),
      runtime: undefined,
      tail: Promise.resolve(),
      pending: 0,
      idleTimer: undefined,
    };
  }

  private enqueueSession<T>(
    state: SessionState,
    task: () => Promise<T>,
    options: { touch: boolean; allowStopping?: boolean },
  ): Promise<T> {
    if (this.stopping && options.allowStopping !== true) {
      return Promise.reject(new Error('daemon stopping'));
    }
    state.pending++;
    if (options.touch) {
      this.scheduleSessionIdle(state);
    }
    const run = state.tail.then(async (): Promise<T> => {
      if (this.stopping && options.allowStopping !== true) {
        throw new Error('daemon stopping');
      }
      this.activeOps++;
      try {
        return await task();
      } finally {
        this.activeOps--;
        this.notifyDrain();
      }
    });
    state.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      state.pending--;
      if (options.touch) {
        this.scheduleSessionIdle(state);
      }
      this.cleanupSessionIfUnused(state);
    });
  }

  private cleanupSessionIfUnused(state: SessionState): void {
    if (state.pending !== 0 || state.runtime !== undefined) {
      return;
    }
    if (state.idleTimer !== undefined) {
      clearTimeout(state.idleTimer);
      state.idleTimer = undefined;
    }
    if (this.sessions.get(state.name) === state) {
      this.sessions.delete(state.name);
    }
  }

  private scheduleSessionIdle(state: SessionState): void {
    if (state.idleTimer !== undefined) {
      clearTimeout(state.idleTimer);
      state.idleTimer = undefined;
    }
    if (this.stopping) {
      return;
    }
    const timer = setTimeout(() => {
      state.idleTimer = undefined;
      void this.onSessionIdle(state);
    }, IDLE_TIMEOUT_MS);
    timer.unref();
    state.idleTimer = timer;
  }

  private async onSessionIdle(state: SessionState): Promise<void> {
    if (this.stopping || this.sessions.get(state.name) !== state) {
      return;
    }
    if (state.pending > 0) {
      this.scheduleSessionIdle(state);
      return;
    }
    try {
      await this.enqueueSession(
        state,
        async () => {
          const runtime = state.runtime;
          if (runtime === undefined) {
            return;
          }
          state.runtime = undefined;
          try {
            await runtime.close();
          } catch {
            // Idle cleanup is best effort.
          }
        },
        { touch: false, allowStopping: true },
      );
    } catch {
      // Session cleanup is best effort.
    }
  }

  private async getRuntime(state: SessionState): Promise<RuntimeLike> {
    if (state.runtime !== undefined) {
      return state.runtime;
    }
    await ensurePrivateDir(state.dir);
    const runtimeUrl = new URL('./runtime.js', import.meta.url).href;
    const runtimeModule = await import(runtimeUrl);
    const RuntimeCtor: unknown = runtimeModule.Runtime;
    if (typeof RuntimeCtor !== 'function') {
      throw new Error('runtime module missing Runtime export');
    }
    const RuntimeConstructor = RuntimeCtor as new (dir: string) => RuntimeLike;
    const runtime = new RuntimeConstructor(state.dir);
    state.runtime = runtime;
    return runtime;
  }

  private scheduleDaemonIdle(): void {
    this.clearDaemonIdleTimer();
    if (this.stopping) {
      return;
    }
    const timer = setTimeout(() => {
      this.daemonIdleTimer = undefined;
      if (this.stopping) {
        return;
      }
      if (this.activeRequests > 0 || this.activeOps > 0) {
        this.scheduleDaemonIdle();
        return;
      }
      void this.shutdown().catch(() => process.exit(1));
    }, IDLE_TIMEOUT_MS);
    timer.unref();
    this.daemonIdleTimer = timer;
  }

  private clearDaemonIdleTimer(): void {
    if (this.daemonIdleTimer !== undefined) {
      clearTimeout(this.daemonIdleTimer);
      this.daemonIdleTimer = undefined;
    }
  }

  private touchDaemon(): void {
    this.scheduleDaemonIdle();
  }

  private notifyDrain(): void {
    if (this.activeRequests > 0 || this.activeOps > 0) {
      return;
    }
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const waiter of waiters) {
      waiter();
    }
  }

  private async waitForDrain(): Promise<void> {
    while (this.activeRequests > 0 || this.activeOps > 0) {
      await new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve);
      });
    }
  }

  private closeServer(): Promise<void> {
    if (this.serverClosePromise !== undefined) {
      return this.serverClosePromise;
    }
    const server = this.server;
    if (server === undefined || !server.listening) {
      this.serverClosePromise = Promise.resolve();
      return this.serverClosePromise;
    }
    this.serverClosePromise = new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    return this.serverClosePromise;
  }

  private async closeAllSessions(): Promise<void> {
    const states = [...this.sessions.values()];
    this.sessions.clear();
    const closers: Array<Promise<void>> = [];
    for (const state of states) {
      if (state.idleTimer !== undefined) {
        clearTimeout(state.idleTimer);
        state.idleTimer = undefined;
      }
      const runtime = state.runtime;
      state.runtime = undefined;
      if (runtime !== undefined) {
        closers.push(
          (async () => {
            try {
              await runtime.close();
            } catch {
              // Shutdown still proceeds when a runtime fails to close.
            }
          })(),
        );
      }
    }
    await Promise.all(closers);
  }

  private destroyIdleSockets(keep?: Socket): void {
    for (const socket of this.sockets) {
      if (socket === keep) {
        continue;
      }
      if (!socket.writableEnded) {
        socket.destroy();
      }
    }
  }

  private destroyAllSockets(): void {
    for (const socket of this.sockets) {
      socket.destroy();
    }
  }

  private async cleanup(): Promise<void> {
    if (this.cleaned) {
      return;
    }
    this.cleaned = true;
    this.clearDaemonIdleTimer();
    for (const state of this.sessions.values()) {
      if (state.idleTimer !== undefined) {
        clearTimeout(state.idleTimer);
        state.idleTimer = undefined;
      }
    }
    this.sessions.clear();
    await safeUnlink(this.socketPath).catch(() => {});
    await this.releaseLock();
  }

  private async performShutdown(stopSocket?: Socket): Promise<void> {
    const closePromise = this.closeServer();
    try {
      await this.waitForDrain();
      await this.closeAllSessions();
      if (stopSocket !== undefined) {
        await this.sendResponse(stopSocket, { ok: true, result: '' });
      }
      this.destroyIdleSockets(stopSocket);
      await waitWithTimeout(closePromise, SHUTDOWN_SOCKET_WAIT_MS);
      this.destroyAllSockets();
      await waitWithTimeout(closePromise, SHUTDOWN_SOCKET_FINAL_WAIT_MS);
    } finally {
      await this.cleanup().catch(() => {});
      process.exit(0);
    }
  }

  private async sendResponse(socket: Socket, response: WireResponse): Promise<void> {
    if (socket.destroyed || socket.writableEnded) {
      return;
    }
    let frame: Buffer;
    try {
      frame = encodeFrame(response);
    } catch {
      frame = encodeFrame({ ok: false, error: 'response encoding failed' });
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        socket.removeListener('close', finish);
        socket.removeListener('error', finish);
        resolve();
      };
      socket.once('close', finish);
      socket.once('error', finish);
      socket.end(frame, finish);
    });
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const daemon = new Daemon(resolveLpxHome());
  const started = await daemon.start();
  if (!started) {
    return;
  }
  let signalCount = 0;
  const handleSignal = (signal: NodeJS.Signals): void => {
    signalCount++;
    if (signalCount > 1) {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    }
    void daemon.shutdown().catch(() => process.exit(1));
  };
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('SIGINT', () => handleSignal('SIGINT'));
}

if (isMainModule()) {
  main().catch((error: unknown) => {
    process.stderr.write(`lpx daemon: ${errorMessage(error)}\n`);
    process.exit(1);
  });
}
