import { spawn } from 'node:child_process';
import type { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  MAX_REQUEST_BYTES,
  connectUnixSocket,
  daemonSocketPath,
  encodeFrame,
  redactFillInputs,
  requireAbsolutePath,
  resolveLpxHome,
  validateArgs,
  validateOp,
  validateSessionName,
} from './daemon.js';

const START_TIMEOUT_MS = 15_000;
const SOCKET_CONNECT_TIMEOUT_MS = 300;
const LOCK_RETRY_MS = 25;

type WireResponse =
  | { ok: true; result: string }
  | { ok: false; error: string };

export async function request(session: string, op: string, args: string[]): Promise<string> {
  const sessionName = validateSessionName(session);
  const operation = validateOp(op);
  const operationArgs = validateArgs(args);
  if (operation === 'import' || operation === 'export') {
    requireAbsolutePath(operation, operationArgs);
  }
  const frame = encodeFrame({ v: 1, session: sessionName, op: operation, args: operationArgs });
  if (frame.length - 4 > MAX_REQUEST_BYTES) {
    throw new Error('request too large');
  }
  const home = resolveLpxHome();
  const socketPath = daemonSocketPath(home);
  const socket = await connectOrStart(home, socketPath);
  let responseText: string;
  try {
    const responsePromise = readFrame(socket);
    void responsePromise.catch(() => {});
    await writeFrame(socket, frame);
    responseText = await responsePromise;
  } catch (error) {
    socket.destroy();
    const message = redactFillInputs(errorMessage(error), operation, operationArgs);
    throw new Error(message);
  }
  socket.destroy();
  let response: unknown;
  try {
    response = JSON.parse(responseText);
  } catch {
    throw new Error('invalid daemon response');
  }
  if (!isWireResponse(response)) {
    throw new Error('invalid daemon response');
  }
  if (response.ok) {
    return response.result;
  }
  const message = redactFillInputs(response.error, operation, operationArgs);
  throw new Error(message.length > 0 ? message : 'daemon request failed');
}

function isWireResponse(value: unknown): value is WireResponse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record['ok'] === true) {
    return typeof record['result'] === 'string';
  }
  if (record['ok'] === false) {
    return typeof record['error'] === 'string';
  }
  return false;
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function connectOrStart(home: string, socketPath: string): Promise<Socket> {
  const existing = await connectUnixSocket(socketPath, SOCKET_CONNECT_TIMEOUT_MS);
  if (existing !== null) {
    return existing;
  }
  spawnDaemon(home);
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (true) {
    const socket = await connectUnixSocket(socketPath, SOCKET_CONNECT_TIMEOUT_MS);
    if (socket !== null) {
      return socket;
    }
    if (Date.now() >= deadline) {
      throw new Error('timed out starting daemon');
    }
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

function writeFrame(socket: Socket, frame: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.removeListener('error', onError);
      if (error !== undefined) {
        reject(error);
      } else {
        resolve();
      }
    };
    const onError = (error: Error): void => finish(error);
    socket.once('error', onError);
    try {
      socket.write(frame, (error?: Error | null) => {
        if (error !== undefined && error !== null) {
          finish(error);
        } else {
          finish();
        }
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(errorMessage(error)));
    }
  });
}

function readFrame(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let total = 0;
    let expected = -1;
    let settled = false;
    const cleanup = (): void => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      if (settled) {
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
      if (expected < 0 && total >= 4) {
        const first = chunks[0];
        const header = first !== undefined && first.length >= 4 ? first : Buffer.concat(chunks, total);
        expected = header.readUInt32BE(0);
      }
      if (expected >= 0 && total >= 4 + expected) {
        const all = Buffer.concat(chunks, total);
        const text = all.subarray(4, 4 + expected).toString('utf8');
        settled = true;
        cleanup();
        resolve(text);
      }
    };
    const onError = (error: Error): void => fail(error);
    const onClose = (): void => fail(new Error('daemon connection closed'));
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}
