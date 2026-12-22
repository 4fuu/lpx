#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { resolve as resolvePath } from 'node:path';
import { URL } from 'node:url';
import { findBinary } from '@lightpanda/browser';
import { ROOT_HELP } from './help.js';

const SESSION_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,48}$/;
const NATIVE_COMMANDS = new Set([
  'fetch',
  'serve',
  'mcp',
  'agent',
  'run',
  'version',
  'completion',
  'help',
  'native',
]);
const FORWARDED_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

type OptionKind = 'flag' | 'value';
type OptionSpec = Record<string, OptionKind>;

type ParseOutcome =
  | { kind: 'help' }
  | { kind: 'native'; args: string[] }
  | { kind: 'request'; session: string; op: string; args: string[] }
  | { kind: 'fillStdin'; session: string; target: string }
  | { kind: 'error'; message: string };

interface ParsedOptions {
  positionals: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

type OptionsResult =
  | { ok: true; options: ParsedOptions }
  | { ok: false; message: string };

interface Client {
  request(session: string, op: string, args: string[]): Promise<string>;
}

function error(message: string): ParseOutcome {
  return { kind: 'error', message };
}

function hasHelpToken(tokens: string[]): boolean {
  for (const token of tokens) {
    if (token === '--') return false;
    if (token === '--help' || token === '-h') return true;
  }
  return false;
}

function nativePassthrough(argv: string[]): string[] | null {
  const first = argv[0];
  if (first === undefined) return null;
  if (first === 'native') return argv.slice(1);
  if (first === 'help') return argv.length > 1 ? argv : null;
  if (NATIVE_COMMANDS.has(first)) return argv;
  return null;
}

function validateSession(name: string): string | null {
  if (!SESSION_NAME_PATTERN.test(name)) {
    return 'invalid session name: use 1 to 48 characters from A-Z, a-z, 0-9, _ and -';
  }
  return null;
}

function validateUrl(raw: string): string | null {
  if (raw.length === 0) return 'URL must not be empty';
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return 'invalid URL: expected an absolute http:// or https:// URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'unsupported URL protocol: only http:// and https:// are allowed';
  }
  return null;
}

function validateTarget(value: string): string | null {
  if (value.length === 0) return 'target must be a non-empty CSS selector or @ID';
  if (!value.startsWith('@')) return null;
  const idText = value.slice(1);
  if (!/^[1-9]\d*$/.test(idText)) {
    return 'invalid snapshot ID: use @ followed by a positive integer';
  }
  if (!Number.isSafeInteger(Number(idText))) {
    return 'invalid snapshot ID: integer is too large';
  }
  return null;
}

function unknownOptionMessage(command: string, name: string, redact: boolean): string {
  if (redact) {
    return `unknown option for '${command}'; put '--' before TEXT that starts with '-'`;
  }
  return `unknown option '${name}' for '${command}'`;
}

function parseOptions(
  command: string,
  tokens: string[],
  spec: OptionSpec,
  redactUnknown = false,
): OptionsResult {
  const positionals: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  let optionsEnded = false;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (optionsEnded) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      optionsEnded = true;
      continue;
    }
    if (token.startsWith('--')) {
      const equals = token.indexOf('=');
      const name = equals === -1 ? token : token.slice(0, equals);
      const inline = equals === -1 ? undefined : token.slice(equals + 1);
      const kind = spec[name];
      if (kind === undefined) {
        return { ok: false, message: unknownOptionMessage(command, name, redactUnknown) };
      }
      if (kind === 'flag') {
        if (inline !== undefined) {
          return { ok: false, message: `option '${name}' does not take a value` };
        }
        if (flags.has(name)) {
          return { ok: false, message: `option '${name}' cannot be repeated` };
        }
        flags.add(name);
        continue;
      }
      if (values.has(name)) {
        return { ok: false, message: `option '${name}' cannot be repeated` };
      }
      let value: string;
      if (inline !== undefined) {
        value = inline;
      } else {
        const next = tokens[index + 1];
        if (next === undefined || next === '--' || next.startsWith('--')) {
          return { ok: false, message: `option '${name}' requires a value` };
        }
        value = next;
        index += 1;
      }
      if (value.length === 0) {
        return { ok: false, message: `option '${name}' requires a non-empty value` };
      }
      values.set(name, value);
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      if (redactUnknown) {
        return { ok: false, message: unknownOptionMessage(command, token, true) };
      }
      return { ok: false, message: `unknown option '${token}' for '${command}'` };
    }
    positionals.push(token);
  }

  return { ok: true, options: { positionals, flags, values } };
}

function parseArgs(argv: string[]): ParseOutcome {
  const native = nativePassthrough(argv);
  if (native !== null) return { kind: 'native', args: native };

  let index = 0;
  let session = 'default';
  let sessionSeen = false;
  while (index < argv.length) {
    const token = argv[index];
    if (token === undefined) break;
    if (token === '--session') {
      if (sessionSeen) return error('option --session may only be given once');
      const value = argv[index + 1];
      if (value === undefined) return error('option --session requires NAME');
      const invalid = validateSession(value);
      if (invalid !== null) return error(invalid);
      session = value;
      sessionSeen = true;
      index += 2;
      continue;
    }
    if (token.startsWith('--session=')) {
      if (sessionSeen) return error('option --session may only be given once');
      const value = token.slice('--session='.length);
      const invalid = validateSession(value);
      if (invalid !== null) return error(invalid);
      session = value;
      sessionSeen = true;
      index += 1;
      continue;
    }
    break;
  }

  if (index >= argv.length) return error('missing command');
  const command = argv[index]!;
  const rest = argv.slice(index + 1);

  if (command === '--help' || command === '-h') return { kind: 'help' };
  if (command === 'help' && rest.length === 0) return { kind: 'help' };
  if (hasHelpToken(rest)) return { kind: 'help' };
  if (NATIVE_COMMANDS.has(command)) {
    return error(
      `native command '${command}' must be invoked directly without LPX global options; run lpx ${command}`,
    );
  }

  switch (command) {
    case 'open': {
      const parsed = parseOptions(command, rest, { '--wait-selector': 'value' });
      if (!parsed.ok) return error(parsed.message);
      const { positionals, values } = parsed.options;
      if (positionals.length === 0) return error('open requires a URL');
      if (positionals.length > 1) return error('open accepts exactly one URL');
      const url = positionals[0]!;
      const urlError = validateUrl(url);
      if (urlError !== null) return error(urlError);
      const wait = values.get('--wait-selector');
      const args = wait === undefined ? [url] : [url, '--wait-selector', wait];
      return { kind: 'request', session, op: 'open', args };
    }
    case 'read': {
      const parsed = parseOptions(command, rest, {
        '--json': 'flag',
        '--wait-selector': 'value',
      });
      if (!parsed.ok) return error(parsed.message);
      const { positionals, flags, values } = parsed.options;
      if (positionals.length > 1) return error('read accepts at most one URL');
      const url = positionals[0];
      if (url !== undefined) {
        const urlError = validateUrl(url);
        if (urlError !== null) return error(urlError);
      }
      const args: string[] = [];
      if (url !== undefined) args.push(url);
      if (flags.has('--json')) args.push('--json');
      const wait = values.get('--wait-selector');
      if (wait !== undefined) args.push('--wait-selector', wait);
      return { kind: 'request', session, op: 'read', args };
    }
    case 'html':
    case 'markdown':
    case 'snapshot':
    case 'back':
    case 'close':
    case 'stop': {
      const parsed = parseOptions(command, rest, {});
      if (!parsed.ok) return error(parsed.message);
      if (parsed.options.positionals.length > 0) {
        return error(`command '${command}' takes no arguments`);
      }
      return { kind: 'request', session, op: command, args: [] };
    }
    case 'click': {
      const parsed = parseOptions(command, rest, {});
      if (!parsed.ok) return error(parsed.message);
      const { positionals } = parsed.options;
      if (positionals.length === 0) return error('click requires a CSS selector or @ID');
      if (positionals.length > 1) return error('click takes exactly one target');
      const target = positionals[0]!;
      const targetError = validateTarget(target);
      if (targetError !== null) return error(targetError);
      return { kind: 'request', session, op: 'click', args: [target] };
    }
    case 'fill': {
      const parsed = parseOptions(command, rest, { '--stdin': 'flag' }, true);
      if (!parsed.ok) return error(parsed.message);
      const { positionals, flags } = parsed.options;
      if (positionals.length === 0) {
        return error('fill requires a CSS selector or @ID target');
      }
      const target = positionals[0]!;
      const targetError = validateTarget(target);
      if (targetError !== null) return error(targetError);
      if (flags.has('--stdin')) {
        if (positionals.length > 1) {
          return error('fill --stdin cannot be combined with TEXT');
        }
        return { kind: 'fillStdin', session, target };
      }
      if (positionals.length < 2) return error('fill requires TEXT or --stdin');
      const text = positionals.slice(1).join(' ');
      return { kind: 'request', session, op: 'fill', args: [target, text] };
    }
    case 'press': {
      const parsed = parseOptions(command, rest, {});
      if (!parsed.ok) return error(parsed.message);
      const { positionals } = parsed.options;
      if (positionals.length !== 1) return error('press requires exactly one KEY');
      const key = positionals[0]!;
      if (key.length === 0) return error('press requires a non-empty KEY');
      return { kind: 'request', session, op: 'press', args: [key] };
    }
    case 'scroll': {
      const parsed = parseOptions(command, rest, {});
      if (!parsed.ok) return error(parsed.message);
      const { positionals } = parsed.options;
      if (positionals.length !== 1) {
        return error('scroll requires a direction: up or down');
      }
      const direction = positionals[0]!;
      if (direction !== 'up' && direction !== 'down') {
        return error("scroll direction must be 'up' or 'down'");
      }
      return { kind: 'request', session, op: 'scroll', args: [direction] };
    }
    case 'wait': {
      const parsed = parseOptions(command, rest, {});
      if (!parsed.ok) return error(parsed.message);
      const { positionals } = parsed.options;
      if (positionals.length !== 1) {
        return error('wait requires exactly one CSS selector');
      }
      const selector = positionals[0]!;
      if (selector.length === 0) {
        return error('wait requires a non-empty CSS selector');
      }
      return { kind: 'request', session, op: 'wait', args: [selector] };
    }
    case 'session': {
      const parsed = parseOptions(command, rest, {});
      if (!parsed.ok) return error(parsed.message);
      const { positionals } = parsed.options;
      if (positionals.length === 0) {
        return error('session requires a subcommand: list or close NAME');
      }
      const subcommand = positionals[0]!;
      if (subcommand === 'list') {
        if (positionals.length !== 1) return error('session list takes no arguments');
        return { kind: 'request', session, op: 'sessions', args: [] };
      }
      if (subcommand === 'close') {
        if (positionals.length !== 2) {
          return error('session close requires exactly one NAME');
        }
        const name = positionals[1]!;
        const nameError = validateSession(name);
        if (nameError !== null) return error(nameError);
        return { kind: 'request', session: name, op: 'close', args: [] };
      }
      return error(`unknown session subcommand '${subcommand}'; expected list or close NAME`);
    }
    case 'state': {
      const parsed = parseOptions(command, rest, {});
      if (!parsed.ok) return error(parsed.message);
      const { positionals } = parsed.options;
      if (positionals.length === 0) {
        return error('state requires a subcommand: import FILE, export FILE, or clear');
      }
      const subcommand = positionals[0]!;
      if (subcommand === 'clear') {
        if (positionals.length !== 1) return error('state clear takes no arguments');
        return { kind: 'request', session, op: 'clear', args: [] };
      }
      if (subcommand === 'import' || subcommand === 'export') {
        if (positionals.length !== 2) {
          return error(`state ${subcommand} requires exactly one FILE`);
        }
        const file = positionals[1]!;
        if (file.length === 0) {
          return error(`state ${subcommand} requires a non-empty FILE`);
        }
        return {
          kind: 'request',
          session,
          op: subcommand,
          args: [resolvePath(file)],
        };
      }
      return error(
        `unknown state subcommand '${subcommand}'; expected import FILE, export FILE, or clear`,
      );
    }
    default:
      return error(
        command.startsWith('-') ? `unknown option '${command}'` : `unknown command '${command}'`,
      );
  }
}

function errorMessage(errorValue: unknown): string {
  if (errorValue instanceof Error) {
    return errorValue.message.length > 0 ? errorValue.message : errorValue.name;
  }
  if (typeof errorValue === 'string') return errorValue;
  return 'unknown error';
}

function redactValues(message: string, values: string[]): string {
  let result = message;
  const sorted = values.filter((value) => value.length > 0).sort((a, b) => b.length - a.length);
  for (const value of sorted) {
    result = result.split(value).join('[redacted]');
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped.length > 0 && escaped !== value) {
      result = result.split(escaped).join('[redacted]');
    }
  }
  return result;
}

function writeError(message: string): void {
  process.stderr.write(`lpx: ${message}\n`);
}

function writeResult(result: string): void {
  if (result.length === 0) return;
  process.stdout.write(result);
  if (!result.endsWith('\n')) process.stdout.write('\n');
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(
      typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk as Uint8Array),
    );
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function loadClient(): Promise<Client> {
  const clientUrl = new URL('./client.js', import.meta.url).href;
  let loaded: unknown;
  try {
    loaded = await import(clientUrl);
  } catch (errorValue) {
    throw new Error(`cannot load daemon client module: ${errorMessage(errorValue)}`);
  }
  if (typeof loaded !== 'object' || loaded === null) {
    throw new Error('daemon client module does not export request(session, op, args)');
  }
  const candidate = (loaded as { request?: unknown }).request;
  if (typeof candidate !== 'function') {
    throw new Error('daemon client module does not export request(session, op, args)');
  }
  const request = candidate as unknown as (
    session: string,
    op: string,
    args: string[],
  ) => Promise<string>;
  return {
    request: (session, op, args) => request(session, op, args),
  };
}

async function runNative(args: string[]): Promise<number> {
  let binary: string;
  try {
    binary = findBinary();
  } catch (errorValue) {
    writeError(errorMessage(errorValue));
    return 1;
  }

  return await new Promise<number>((resolve) => {
    let settled = false;
    const child = spawn(binary, args, { stdio: 'inherit' });
    const forwarders = new Map<NodeJS.Signals, () => void>();

    const cleanup = (): void => {
      for (const [signal, handler] of forwarders) {
        process.removeListener(signal, handler);
      }
      forwarders.clear();
    };

    for (const signal of FORWARDED_SIGNALS) {
      const handler = (): void => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill(signal);
        }
      };
      forwarders.set(signal, handler);
      process.on(signal, handler);
    }

    child.once('error', (errorValue) => {
      if (settled) return;
      settled = true;
      cleanup();
      writeError(`failed to start native lightpanda: ${errorMessage(errorValue)}`);
      resolve(1);
    });

    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal !== null) {
        try {
          process.kill(process.pid, signal);
        } catch {
          resolve(128 + (osConstants.signals[signal] ?? 0));
          return;
        }
        setTimeout(() => {
          resolve(128 + (osConstants.signals[signal] ?? 0));
        }, 50);
        return;
      }
      resolve(code ?? 1);
    });
  });
}

async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.kind === 'help') {
    process.stdout.write(ROOT_HELP);
    return 0;
  }
  if (parsed.kind === 'native') {
    return await runNative(parsed.args);
  }
  if (parsed.kind === 'error') {
    writeError(parsed.message);
    process.stderr.write("Run 'lpx --help' for usage.\n");
    return 2;
  }

  let requestSpec: { session: string; op: string; args: string[] };
  if (parsed.kind === 'fillStdin') {
    let text: string;
    try {
      text = await readStdin();
    } catch (errorValue) {
      writeError(`failed to read stdin: ${errorMessage(errorValue)}`);
      return 1;
    }
    requestSpec = { session: parsed.session, op: 'fill', args: [parsed.target, text] };
  } else {
    requestSpec = { session: parsed.session, op: parsed.op, args: parsed.args };
  }

  try {
    const client = await loadClient();
    const result = await client.request(requestSpec.session, requestSpec.op, requestSpec.args);
    if (typeof result !== 'string') {
      throw new Error('daemon client returned a non-string result');
    }
    writeResult(result);
    return 0;
  } catch (errorValue) {
    const message = errorMessage(errorValue);
    writeError(
      requestSpec.op === 'fill' ? redactValues(message, requestSpec.args) : message,
    );
    return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (errorValue: unknown) => {
    writeError(errorMessage(errorValue));
    process.exitCode = 1;
  },
);
