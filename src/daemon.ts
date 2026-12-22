import { realpathSync } from 'node:fs';
import { chmod, open, readFile, stat, unlink } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPage } from './page.js';
import { Runtime } from './runtime.js';
import {
  FrameTooLargeError,
  MAX_REQUEST_BYTES,
  connectUnixSocket,
  daemonSocketPath,
  delay,
  encodeFrame,
  ensurePrivateDir,
  errorMessage,
  errnoCode,
  readFrame,
  redactFillInputs,
  requireAbsolutePath,
  resolveLpxHome,
  validateArgs,
  validateOp,
  validateSessionName,
  writeFrame,
} from './client.js';

const LOCK_FILENAME = 'daemon.lock';
const IDLE_TIMEOUT_MS = resolveIdleTimeoutMs(process.env);
const START_TIMEOUT_MS = 15_000;
const LOCK_RETRY_MS = 25;
const SOCKET_CONNECT_TIMEOUT_MS = 250;
const SHUTDOWN_SOCKET_WAIT_MS = 1_000;
const SHUTDOWN_SOCKET_FINAL_WAIT_MS = 200;

interface SessionState {
  name: string;
  dir: string;
  runtime: Runtime | undefined;
  active: boolean;
  tail: Promise<void>;
  pending: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

interface ParsedRequest {
  session: string;
  op: string;
  args: string[];
}

type WireResponse = { ok: true; result: string } | { ok: false; error: string };

function resolveIdleTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env['LPX_IDLE_MS'];
  const value = raw !== undefined && raw.length > 0 ? Number(raw) : NaN;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 15 * 60 * 1000;
}

async function safeUnlink(filePath: string): Promise<void> {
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

function parseRequest(payload: string): ParsedRequest {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    throw new Error('invalid request');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid request');
  const record = value as Record<string, unknown>;
  if (record['v'] !== undefined && record['v'] !== 1) throw new Error('unsupported protocol version');
  return {
    session: validateSessionName(record['session']),
    op: validateOp(record['op']),
    args: validateArgs(record['args']),
  };
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(errorMessage(error));
}

async function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
  private busy = 0;
  private drainWaiters: Array<() => void> = [];
  private daemonIdleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(home: string) {
    this.home = home;
    this.socketPath = daemonSocketPath(home);
    this.lockPath = path.join(home, LOCK_FILENAME);
  }

  async start(): Promise<boolean> {
    await ensurePrivateDir(this.home, 'LPX_HOME');
    await ensurePrivateDir(path.join(this.home, 'sessions'), 'Sessions directory');
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (true) {
      if (await this.canConnect()) return false;
      if (await this.tryAcquireLock()) {
        try {
          if (await this.canConnect()) {
            await this.releaseLock();
            return false;
          }
          await safeUnlink(this.socketPath);
          await this.listen();
          await chmod(this.socketPath, 0o600);
          this.scheduleDaemonIdle();
          return true;
        } catch (error) {
          await this.closeServer();
          await safeUnlink(this.socketPath).catch(() => {});
          await this.releaseLock().catch(() => {});
          throw error;
        }
      }
      await breakStaleLock(this.lockPath);
      if (Date.now() >= deadline) throw new Error('timed out starting daemon');
      await delay(LOCK_RETRY_MS);
    }
  }

  shutdown(stopSocket?: Socket): Promise<void> {
    if (this.shutdownPromise !== undefined) return this.shutdownPromise;
    this.stopping = true;
    this.clearDaemonIdleTimer();
    this.shutdownPromise = this.performShutdown(stopSocket);
    return this.shutdownPromise;
  }

  private async canConnect(): Promise<boolean> {
    const socket = await connectUnixSocket(this.socketPath, SOCKET_CONNECT_TIMEOUT_MS);
    if (socket === null) return false;
    socket.destroy();
    return true;
  }

  private async tryAcquireLock(): Promise<boolean> {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(this.lockPath, 'wx', 0o600);
    } catch (error) {
      if (errnoCode(error) === 'EEXIST') return false;
      throw error;
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    } catch (error) {
      await handle.close().catch(() => {});
      await safeUnlink(this.lockPath);
      throw error;
    }
    await handle.close().catch(() => {});
    this.lockHeld = true;
    return true;
  }

  private async releaseLock(): Promise<void> {
    if (!this.lockHeld) return;
    await safeUnlink(this.lockPath);
    this.lockHeld = false;
  }

  private async listen(): Promise<void> {
    const server = createServer({ allowHalfOpen: true }, (socket) => this.handleConnection(socket));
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
    socket.on('close', () => this.sockets.delete(socket));
    void (async () => {
      let payload: string;
      try {
        payload = await readFrame(socket, MAX_REQUEST_BYTES);
      } catch (error) {
        if (error instanceof FrameTooLargeError) {
          await this.sendResponse(socket, { ok: false, error: 'request too large' });
        } else {
          socket.destroy();
        }
        return;
      }
      await this.processRequestPayload(socket, payload);
    })().catch(() => {});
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
    this.busy++;
    try {
      const result = await this.dispatch(request);
      await this.sendResponse(socket, { ok: true, result });
    } catch (error) {
      await this.sendResponse(socket, {
        ok: false,
        error: redactFillInputs(errorMessage(error), request.op, request.args),
      });
    } finally {
      this.busy--;
      if (!this.stopping) this.touchDaemon();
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
        return this.runStateTask(request.session, (runtime) => runtime.importState(filePath));
      }
      case 'export': {
        const filePath = requireAbsolutePath('export', request.args);
        return this.runStateTask(request.session, (runtime) => runtime.exportState(filePath));
      }
      case 'clear':
        return this.runStateTask(request.session, (runtime) => runtime.clear());
      default:
        return this.runSessionTask(request.session, async (state) => {
          const runtime = await this.getRuntime(state);
          const result = await runPage(runtime, request.op, request.args);
          state.active = true;
          return result;
        });
    }
  }

  private listSessions(): string {
    return [...this.sessions.values()]
      .filter((state) => state.active)
      .map((state) => state.name)
      .sort()
      .join('\n');
  }

  private closeSession(name: string): Promise<string> {
    const state = this.sessions.get(name);
    if (state === undefined) return Promise.resolve('');
    return this.enqueue(state, async () => {
      const runtime = state.runtime;
      this.deactivate(state);
      if (runtime !== undefined) await runtime.close();
      return '';
    });
  }

  private runStateTask(name: string, operation: (runtime: Runtime) => Promise<void>): Promise<string> {
    return this.runSessionTask(name, async (state) => {
      const runtime = await this.getRuntime(state);
      try {
        await operation(runtime);
      } finally {
        this.deactivate(state);
      }
      return '';
    });
  }

  private runSessionTask(
    name: string,
    task: (state: SessionState) => Promise<string>,
  ): Promise<string> {
    if (this.stopping) return Promise.reject(new Error('daemon stopping'));
    let state = this.sessions.get(name);
    if (state === undefined) {
      state = this.createSession(name);
      this.sessions.set(name, state);
    }
    const sessionState = state;
    return this.enqueue(sessionState, () => task(sessionState));
  }

  private createSession(name: string): SessionState {
    return {
      name,
      dir: path.join(this.home, 'sessions', name),
      runtime: undefined,
      active: false,
      tail: Promise.resolve(),
      pending: 0,
      idleTimer: undefined,
    };
  }

  private enqueue<T>(state: SessionState, task: () => Promise<T>, touch = true): Promise<T> {
    if (this.stopping) return Promise.reject(new Error('daemon stopping'));
    state.pending++;
    if (touch) this.scheduleSessionIdle(state);
    const run = state.tail.then(async (): Promise<T> => {
      if (this.stopping) throw new Error('daemon stopping');
      this.busy++;
      try {
        return await task();
      } finally {
        this.busy--;
        this.notifyDrain();
      }
    });
    state.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      state.pending--;
      if (touch) this.scheduleSessionIdle(state);
      this.cleanupSessionIfUnused(state);
    });
  }

  private deactivate(state: SessionState): void {
    state.runtime = undefined;
    state.active = false;
    if (state.idleTimer !== undefined) {
      clearTimeout(state.idleTimer);
      state.idleTimer = undefined;
    }
  }

  private cleanupSessionIfUnused(state: SessionState): void {
    if (state.pending !== 0 || state.runtime !== undefined) return;
    if (state.idleTimer !== undefined) {
      clearTimeout(state.idleTimer);
      state.idleTimer = undefined;
    }
    if (this.sessions.get(state.name) === state) this.sessions.delete(state.name);
  }

  private scheduleSessionIdle(state: SessionState): void {
    if (state.idleTimer !== undefined) {
      clearTimeout(state.idleTimer);
      state.idleTimer = undefined;
    }
    if (this.stopping) return;
    const timer = setTimeout(() => {
      state.idleTimer = undefined;
      void this.onSessionIdle(state);
    }, IDLE_TIMEOUT_MS);
    timer.unref();
    state.idleTimer = timer;
  }

  private async onSessionIdle(state: SessionState): Promise<void> {
    if (this.stopping || this.sessions.get(state.name) !== state) return;
    if (state.pending > 0) {
      this.scheduleSessionIdle(state);
      return;
    }
    try {
      await this.enqueue(
        state,
        async () => {
          const runtime = state.runtime;
          this.deactivate(state);
          if (runtime !== undefined) await runtime.close().catch(() => {});
        },
        false,
      );
    } catch {
      // Idle cleanup is best effort.
    }
  }

  private async getRuntime(state: SessionState): Promise<Runtime> {
    if (state.runtime !== undefined) return state.runtime;
    await ensurePrivateDir(state.dir, 'Session directory');
    const runtime = new Runtime(state.dir);
    state.runtime = runtime;
    return runtime;
  }

  private scheduleDaemonIdle(): void {
    this.clearDaemonIdleTimer();
    if (this.stopping) return;
    const timer = setTimeout(() => {
      this.daemonIdleTimer = undefined;
      if (this.stopping) return;
      if (this.busy > 0) {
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
    if (this.busy > 0) return;
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const waiter of waiters) waiter();
  }

  private async waitForDrain(): Promise<void> {
    while (this.busy > 0) {
      await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
    }
  }

  private closeServer(): Promise<void> {
    if (this.serverClosePromise !== undefined) return this.serverClosePromise;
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
    const failures: string[] = [];
    await Promise.all(
      states.map(async (state) => {
        const runtime = state.runtime;
        this.deactivate(state);
        if (runtime === undefined) return;
        try {
          await runtime.close();
        } catch (error) {
          failures.push(`${state.name}: ${errorMessage(error)}`);
        }
      }),
    );
    if (failures.length > 0) throw new Error(`Failed to close sessions: ${failures.join('; ')}`);
  }

  private destroySockets(keep?: Socket, idleOnly = false): void {
    for (const socket of this.sockets) {
      if (socket === keep || (idleOnly && socket.writableEnded)) continue;
      socket.destroy();
    }
  }

  private async cleanup(): Promise<void> {
    this.clearDaemonIdleTimer();
    for (const state of this.sessions.values()) {
      if (state.idleTimer !== undefined) clearTimeout(state.idleTimer);
    }
    this.sessions.clear();
    await safeUnlink(this.socketPath);
    await this.releaseLock();
  }

  private async performShutdown(stopSocket?: Socket): Promise<void> {
    const closePromise = this.closeServer();
    let failure: Error | undefined;
    try {
      await this.waitForDrain();
      try {
        await this.closeAllSessions();
      } catch (error) {
        failure = toError(error);
      }
      try {
        await this.cleanup();
      } catch (error) {
        failure ??= toError(error);
      }
      if (stopSocket !== undefined) {
        if (failure !== undefined) {
          await this.sendResponse(stopSocket, { ok: false, error: errorMessage(failure) });
        } else {
          await this.sendResponse(stopSocket, { ok: true, result: '' });
        }
      }
      this.destroySockets(stopSocket, true);
      await waitWithTimeout(closePromise, SHUTDOWN_SOCKET_WAIT_MS);
      this.destroySockets();
      await waitWithTimeout(closePromise, SHUTDOWN_SOCKET_FINAL_WAIT_MS);
    } finally {
      await this.cleanup().catch(() => {});
      process.exit(failure !== undefined ? 1 : 0);
    }
  }

  private async sendResponse(socket: Socket, response: WireResponse): Promise<void> {
    if (socket.destroyed || socket.writableEnded) return;
    let frame: Buffer;
    try {
      frame = encodeFrame(response);
    } catch {
      frame = encodeFrame({ ok: false, error: 'response encoding failed' });
    }
    try {
      await writeFrame(socket, frame, true);
    } catch {
      // The client disconnected before receiving the response.
    }
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const daemon = new Daemon(resolveLpxHome());
  if (!(await daemon.start())) return;
  let signalCount = 0;
  const handleSignal = (signal: NodeJS.Signals): void => {
    signalCount++;
    if (signalCount > 1) process.exit(signal === 'SIGINT' ? 130 : 143);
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
