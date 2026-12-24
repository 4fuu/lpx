#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { resolve as resolvePath } from 'node:path';
import { URL } from 'node:url';
import { parseArgs } from 'node:util';
import { findBinary } from '@lightpanda/browser';
import { request } from './client.js';
import { ROOT_HELP } from './help.js';

const SESSION_RE = /^[a-zA-Z0-9_-]{1,48}$/;
const MAX_STDIN_BYTES = 64 * 1024;
const NATIVE_COMMANDS = new Set('fetch serve mcp agent run version completion help native'.split(' '));
const FORWARDED_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

type OptionConfig = { type: 'string' | 'boolean'; short?: string };
type CliOptions = Record<string, OptionConfig>;
type CliValues = Record<string, string | boolean | undefined>;
type Outcome =
  | { kind: 'help' }
  | { kind: 'native'; args: string[] }
  | { kind: 'request'; session: string; op: string; args: string[] }
  | { kind: 'fillStdin'; session: string; target: string };
type Handler = (session: string, rest: string[]) => Outcome;

class UsageError extends Error {}

for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (error: Error) => {
    if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0);
    throw error;
  });
}

function usage(message: string): never {
  throw new UsageError(message);
}

const req = (session: string, op: string, args: string[]): Outcome =>
  ({ kind: 'request', session, op, args });

const sessionError = (name: string): string | null => SESSION_RE.test(name)
  ? null
  : 'invalid session name: use 1 to 48 characters from A-Z, a-z, 0-9, _ and -';

function urlError(value: string): string | null {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:'
      ? null
      : 'unsupported URL protocol: only http:// and https:// are allowed';
  } catch {
    return 'invalid URL: expected an absolute http:// or https:// URL';
  }
}

function targetError(value: string): string | null {
  if (value.length === 0) return 'target must be a non-empty CSS selector or @ID';
  if (!value.startsWith('@')) return null;
  const id = value.slice(1);
  return /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))
    ? null
    : 'invalid snapshot ID: use @ followed by a positive safe integer';
}

function parseErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return 'invalid arguments';
  const first = error.message.split('\n')[0] ?? error.message;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const match = /Unknown option '([^']+)'/.exec(first);
    return match ? `unknown option '${match[1]}'` : 'unknown option';
  }
  if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
    const match = /Option '([^' <]+)/.exec(first);
    const name = match?.[1] ?? '?';
    return /argument missing|argument is ambiguous/i.test(first)
      ? `option '${name}' requires a value`
      : `option '${name}' does not take a value`;
  }
  return first;
}

function cli(
  command: string,
  args: string[],
  options: CliOptions = {},
  redact = false,
): { values: CliValues; positionals: string[] } {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({ args, options, strict: true, allowPositionals: true, tokens: true });
  } catch (error) {
    if (redact) {
      throw new UsageError(`unknown option for '${command}'; put '--' before TEXT that starts with '-'`);
    }
    throw new UsageError(parseErrorMessage(error));
  }
  const seen = new Set<string>();
  for (const token of parsed.tokens ?? []) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) usage(`option '--${token.name}' cannot be repeated`);
    seen.add(token.name);
  }
  return { values: parsed.values as CliValues, positionals: parsed.positionals };
}

function one(values: string[], message: string): string {
  if (values.length !== 1) usage(message);
  return values[0]!;
}

const single = (command: string, rest: string[], message: string): string =>
  one(cli(command, rest).positionals, message);

const checkUrl = (value: string): string => {
  const bad = urlError(value);
  if (bad !== null) usage(bad);
  return value;
};

const checkTarget = (value: string): string => {
  const bad = targetError(value);
  if (bad !== null) usage(bad);
  return value;
};

function waitSelector(values: CliValues): string | undefined {
  const value = values['wait-selector'];
  if (typeof value !== 'string') return undefined;
  if (value.length === 0) usage("option '--wait-selector' requires a non-empty value");
  return value;
}

function nativeArgs(argv: string[]): string[] | null {
  const first = argv[0];
  if (first === undefined) return null;
  if (first === 'native') return argv.slice(1);
  if (first === 'help') return argv.length > 1 ? argv : null;
  return NATIVE_COMMANDS.has(first) ? argv : null;
}

function wantsHelp(tokens: string[]): boolean {
  for (const token of tokens) {
    if (token === '--') return false;
    if (token === '--help' || token === '-h') return true;
  }
  return false;
}

const noArgs = (op: string): Handler => (session, rest) => {
  if (cli(op, rest).positionals.length > 0) usage(`command '${op}' takes no arguments`);
  return req(session, op, []);
};

const COMMANDS: Record<string, Handler> = {
  open(session, rest) {
    const p = cli('open', rest, { 'wait-selector': { type: 'string' } });
    const link = checkUrl(one(p.positionals, 'open requires exactly one URL'));
    const wait = waitSelector(p.values);
    return req(session, 'open', wait === undefined ? [link] : [link, '--wait-selector', wait]);
  },
  read(session, rest) {
    const p = cli('read', rest, {
      json: { type: 'boolean' },
      format: { type: 'string' },
      'wait-selector': { type: 'string' },
    });
    if (p.positionals.length > 1) usage('read accepts at most one URL');
    const link = p.positionals[0] === undefined ? undefined : checkUrl(p.positionals[0]);
    const rawFormat = p.values['format'];
    if (rawFormat !== undefined && (typeof rawFormat !== 'string' || !['text', 'markdown', 'html'].includes(rawFormat))) {
      usage("option '--format' requires text, markdown or html");
    }
    const format = typeof rawFormat === 'string' ? rawFormat : undefined;
    const wait = waitSelector(p.values);
    return req(session, 'read', [
      ...(link === undefined ? [] : [link]),
      ...(p.values['json'] === true ? ['--json'] : []),
      ...(format === undefined ? [] : ['--format', format]),
      ...(wait === undefined ? [] : ['--wait-selector', wait]),
    ]);
  },
  html: noArgs('html'),
  markdown: noArgs('markdown'),
  snapshot: noArgs('snapshot'),
  back: noArgs('back'),
  close: noArgs('close'),
  stop: noArgs('stop'),
  click: (session, rest) => req(session, 'click', [
    checkTarget(single('click', rest, 'click requires exactly one CSS selector or @ID')),
  ]),
  fill(session, rest) {
    const p = cli('fill', rest, { stdin: { type: 'boolean' } }, true);
    if (p.positionals.length === 0) usage('fill requires a CSS selector or @ID target');
    const target = checkTarget(p.positionals[0]!);
    if (p.values['stdin'] === true) {
      if (p.positionals.length > 1) usage('fill --stdin cannot be combined with TEXT');
      return { kind: 'fillStdin', session, target };
    }
    if (p.positionals.length < 2) usage('fill requires TEXT or --stdin');
    return req(session, 'fill', [target, p.positionals.slice(1).join(' ')]);
  },
  press(session, rest) {
    const key = single('press', rest, 'press requires exactly one KEY');
    if (key.length === 0) usage('press requires a non-empty KEY');
    return req(session, 'press', [key]);
  },
  scroll(session, rest) {
    const direction = single('scroll', rest, "scroll requires direction 'up' or 'down'");
    if (direction !== 'up' && direction !== 'down') usage("scroll requires direction 'up' or 'down'");
    return req(session, 'scroll', [direction]);
  },
  wait(session, rest) {
    const selector = single('wait', rest, 'wait requires exactly one CSS selector');
    if (selector.length === 0) usage('wait requires a non-empty CSS selector');
    return req(session, 'wait', [selector]);
  },
  session(session, rest) {
    const p = cli('session', rest);
    const [sub, name] = p.positionals;
    if (sub === 'list' && p.positionals.length === 1) return req(session, 'sessions', []);
    if (sub === 'close' && p.positionals.length === 2 && name !== undefined) {
      const bad = sessionError(name);
      if (bad !== null) usage(bad);
      return req(name, 'close', []);
    }
    if (sub === 'list') usage('session list takes no arguments');
    if (sub === 'close') usage('session close requires exactly one NAME');
    return usage(sub === undefined
      ? 'session requires a subcommand: list or close NAME'
      : `unknown session subcommand '${sub}'; expected list or close NAME`);
  },
  state(session, rest) {
    const p = cli('state', rest);
    const [sub, file] = p.positionals;
    if (sub === 'clear' && p.positionals.length === 1) return req(session, 'clear', []);
    if ((sub === 'import' || sub === 'export') && p.positionals.length === 2 && file !== undefined) {
      if (file.length === 0) usage(`state ${sub} requires a non-empty FILE`);
      return req(session, sub, [resolvePath(file)]);
    }
    if (sub === 'clear') usage('state clear takes no arguments');
    if (sub === 'import' || sub === 'export') usage(`state ${sub} requires exactly one FILE`);
    return usage(sub === undefined
      ? 'state requires a subcommand: import FILE, export FILE, or clear'
      : `unknown state subcommand '${sub}'; expected import FILE, export FILE, or clear`);
  },
};

function parseCommand(argv: string[]): Outcome {
  const native = nativeArgs(argv);
  if (native !== null) return { kind: 'native', args: native };
  let index = 0;
  let session = 'default';
  let sessionSeen = false;
  while (index < argv.length) {
    const token = argv[index]!;
    if (token !== '--session' && !token.startsWith('--session=')) break;
    if (sessionSeen) usage('option --session may only be given once');
    const value = token === '--session'
      ? argv[index + 1]
      : token.slice('--session='.length);
    index += token === '--session' ? 2 : 1;
    if (value === undefined) usage('option --session requires NAME');
    const bad = sessionError(value);
    if (bad !== null) usage(bad);
    session = value;
    sessionSeen = true;
  }
  if (index >= argv.length) usage('missing command');
  const command = argv[index]!;
  const rest = argv.slice(index + 1);
  if (command === '--help' || command === '-h' || (command === 'help' && rest.length === 0)) {
    return { kind: 'help' };
  }
  if (wantsHelp(rest)) return { kind: 'help' };
  if (NATIVE_COMMANDS.has(command)) {
    usage(`native command '${command}' must be invoked directly without LPX global options; run lpx ${command}`);
  }
  if (Object.hasOwn(COMMANDS, command)) return COMMANDS[command]!(session, rest);
  return usage(command.startsWith('-') ? `unknown option '${command}'` : `unknown command '${command}'`);
}

function errorMessage(errorValue: unknown): string {
  if (errorValue instanceof Error) {
    return errorValue.message.length > 0 ? errorValue.message : errorValue.name;
  }
  return typeof errorValue === 'string' ? errorValue : 'unknown error';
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
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = typeof chunk === 'string'
      ? Buffer.from(chunk, 'utf8')
      : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > MAX_STDIN_BYTES) throw new Error('stdin input exceeds the 64 KiB request limit');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

const signalCode = (signal: NodeJS.Signals): number => 128 + (osConstants.signals[signal] ?? 0);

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
      for (const [signal, handler] of forwarders) process.removeListener(signal, handler);
      forwarders.clear();
    };
    for (const signal of FORWARDED_SIGNALS) {
      const handler = (): void => {
        if (child.exitCode === null && child.signalCode === null) child.kill(signal);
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
      if (signal === null) return resolve(code ?? 1);
      try {
        process.kill(process.pid, signal);
      } catch {
        return resolve(signalCode(signal));
      }
      setTimeout(() => resolve(signalCode(signal)), 50);
    });
  });
}

async function main(argv: string[]): Promise<number> {
  let outcome: Outcome;
  try {
    outcome = parseCommand(argv);
  } catch (errorValue) {
    if (!(errorValue instanceof UsageError)) throw errorValue;
    writeError(errorValue.message);
    process.stderr.write("Run 'lpx --help' for usage.\n");
    return 2;
  }
  if (outcome.kind === 'help') {
    process.stdout.write(ROOT_HELP);
    return 0;
  }
  if (outcome.kind === 'native') return await runNative(outcome.args);

  const session = outcome.session;
  let op: string;
  let args: string[];
  if (outcome.kind === 'fillStdin') {
    try {
      args = [outcome.target, await readStdin()];
    } catch (errorValue) {
      writeError(errorMessage(errorValue));
      return 1;
    }
    op = 'fill';
  } else {
    op = outcome.op;
    args = outcome.args;
  }
  try {
    const result = await request(session, op, args);
    if (typeof result !== 'string') throw new Error('daemon client returned a non-string result');
    writeResult(result);
    return 0;
  } catch (errorValue) {
    const message = errorMessage(errorValue);
    writeError(op === 'fill' ? redactValues(message, args) : message);
    return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (errorValue: unknown) => {
    writeError(errorMessage(errorValue));
    process.exitCode = 1;
  },
);
