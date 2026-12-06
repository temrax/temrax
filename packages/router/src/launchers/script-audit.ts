import type { AuditReason } from '../types.ts';

// Where the client runs a command: in Windows (the native launcher on a Windows host) or in a POSIX
// system (Linux, macOS, WSL). The shells a command may name differ.
export type CommandPlatform = 'windows' | 'posix';

// The version of this audit and of the session-record reader around it. A remembered qualification
// of the `strict` read confinement holds only for the version it was made under, so raise it with
// every change of what counts as an audited command (a test pins both files by hash).
export const AUDIT_VERSION = 1;

// The audit of one Codex command call: the exact forms of a code-mode script that runs one
// command inside the client's sandbox, and the exact arguments of a direct command call. A call
// in any other form has no command line the profile probe can attribute; it carries the reason.
export type CommandAudit =
  | { readonly kind: 'command'; readonly line: string }
  | { readonly kind: 'unaudited'; readonly reason: AuditReason };

class Unaudited extends Error {
  readonly reason: AuditReason;

  constructor(reason: AuditReason) {
    super(reason);
    this.reason = reason;
  }
}

type Token =
  | { readonly kind: 'name'; readonly text: string }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'integer'; readonly value: number }
  | { readonly kind: 'mark'; readonly text: string };

// Tokens outside a string literal are ASCII only: no other whitespace, no comment, no escape in a
// name, no single-quoted or template string, no number but a plain decimal integer. A string
// literal is a JSON string, whose value JavaScript reads the same.
const SPACE = /[ \t\r\n]+/y;
const NAME = /[A-Za-z_$][A-Za-z0-9_$]*/y;
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9A-Fa-f]{4}))*"/y;
const INTEGER = /(?:0|[1-9][0-9]*)(?![0-9A-Za-z_$.])/y;
// Brackets are tokens so that a list or a computed name reads as the form it breaks, not as an
// unknown character; no audited form contains one.
const MARKS = new Set(['(', ')', '{', '}', '[', ']', ',', ':', ';', '=', '.']);

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const at = (pattern: RegExp, index: number) => {
    pattern.lastIndex = index;
    return pattern.exec(source)?.[0] ?? null;
  };
  let index = 0;
  while (index < source.length) {
    const space = at(SPACE, index);
    if (space !== null) {
      index += space.length;
      continue;
    }
    const name = at(NAME, index);
    const string = name === null ? at(STRING, index) : null;
    const integer = name === null && string === null ? at(INTEGER, index) : null;
    if (name !== null) tokens.push({ kind: 'name', text: name });
    else if (string !== null) tokens.push({ kind: 'string', value: JSON.parse(string) as string });
    else if (integer !== null && Number.isSafeInteger(Number(integer)))
      tokens.push({ kind: 'integer', value: Number(integer) });
    else if (MARKS.has(source[index]!)) tokens.push({ kind: 'mark', text: source[index]! });
    else throw new Unaudited('token');
    index += (name ?? string ?? integer ?? source[index]!).length;
  }
  return tokens;
}

class Cursor {
  #index = 0;
  readonly #tokens: readonly Token[];

  constructor(tokens: readonly Token[]) {
    this.#tokens = tokens;
  }

  peek(): Token | undefined {
    return this.#tokens[this.#index];
  }

  next(reason: AuditReason): Token {
    const token = this.#tokens[this.#index++];
    if (token === undefined) throw new Unaudited(reason);
    return token;
  }

  name(expected: string, reason: AuditReason = 'statement'): void {
    const token = this.next(reason);
    if (token.kind !== 'name' || token.text !== expected) throw new Unaudited(reason);
  }

  mark(expected: string, reason: AuditReason = 'statement'): void {
    const token = this.next(reason);
    if (token.kind !== 'mark' || token.text !== expected) throw new Unaudited(reason);
  }

  // Takes the mark when it comes next; says whether it did.
  skip(mark: string): boolean {
    const token = this.peek();
    if (token?.kind !== 'mark' || token.text !== mark) return false;
    this.#index += 1;
    return true;
  }

  end(): void {
    if (this.#index !== this.#tokens.length) throw new Unaudited('statement');
  }
}

type ValueKind = 'string' | 'shell' | 'boolean' | 'integer';

// The arguments of `exec_command` a single sandboxed command may carry, from the client's own
// declaration of the tool. `workdir` moves relative paths and `tty` changes the output, so a call
// with either is no command the probe attributes; neither is a call with another argument.
const COMMAND_ARGUMENTS: ReadonlyMap<string, ValueKind> = new Map([
  ['cmd', 'string'],
  ['shell', 'shell'],
  ['login', 'boolean'],
  ['max_output_tokens', 'integer'],
  ['yield_time_ms', 'integer'],
]);
// The arguments that ask the client to run a command outside its sandbox, or prepare that.
export const ESCALATION_ARGUMENTS: ReadonlySet<string> = new Set([
  'sandbox_permissions',
  'justification',
  'prefix_rule',
  'with_escalated_permissions',
  'additional_permissions',
]);
// The shells a command may name where it runs: a command that names another shell may fail for that
// reason alone, which the probe would misread as a refusal of the sandbox.
export const SHELLS: Readonly<Record<CommandPlatform, ReadonlySet<string>>> = {
  windows: new Set(['powershell', 'pwsh']),
  posix: new Set(['bash', 'sh']),
};
// The settings the first-line pragma of a script may carry.
const PRAGMA_SETTINGS: ReadonlyMap<string, ValueKind> = new Map([
  ['max_output_tokens', 'integer'],
  ['yield_time_ms', 'integer'],
]);
const PRAGMA = /^[ \t]*\/\/ @exec:([^\r\n]*)\r?\n/u;

function readValue(cursor: Cursor, kind: ValueKind, rules: ObjectRules): string | number | boolean {
  const reason = rules.refusedValue;
  const token = cursor.next(reason);
  if (kind === 'string' && token.kind === 'string') return token.value;
  if (kind === 'shell' && token.kind === 'string' && rules.shells.has(token.value))
    return token.value;
  if (kind === 'integer' && token.kind === 'integer') return token.value;
  if (
    kind === 'boolean' &&
    token.kind === 'name' &&
    (token.text === 'true' || token.text === 'false')
  )
    return token.text === 'true';
  throw new Unaudited(reason);
}

// The keys one object literal may hold: the kind of each allowed key's value, and the reasons a
// key or value outside them carries.
interface ObjectRules {
  readonly allowed: ReadonlyMap<string, ValueKind>;
  readonly shells: ReadonlySet<string>;
  readonly refusedKey: (key: string) => AuditReason;
  readonly refusedValue: AuditReason;
}

const commandRules = (platform: CommandPlatform): ObjectRules => ({
  allowed: COMMAND_ARGUMENTS,
  shells: SHELLS[platform],
  refusedKey: (key) => (ESCALATION_ARGUMENTS.has(key) ? 'escalation' : 'key'),
  refusedValue: 'value',
});
const PRAGMA_RULES: ObjectRules = {
  allowed: PRAGMA_SETTINGS,
  shells: new Set(),
  refusedKey: () => 'pragma',
  refusedValue: 'pragma',
};

// One object literal whose keys the rules allow, each at most once, with a value of its kind; a
// trailing comma is allowed.
function readObject(cursor: Cursor, rules: ObjectRules): Map<string, string | number | boolean> {
  const values = new Map<string, string | number | boolean>();
  cursor.mark('{', rules.refusedValue);
  while (!cursor.skip('}')) {
    const key = cursor.next(rules.refusedValue);
    const name = key.kind === 'name' ? key.text : key.kind === 'string' ? key.value : null;
    if (name === null) throw new Unaudited(rules.refusedValue);
    const kind = rules.allowed.get(name);
    if (kind === undefined || values.has(name)) throw new Unaudited(rules.refusedKey(name));
    cursor.mark(':', rules.refusedValue);
    values.set(name, readValue(cursor, kind, rules));
    if (!cursor.skip(',')) {
      cursor.mark('}', rules.refusedValue);
      break;
    }
  }
  return values;
}

// The command line of the arguments of one `exec_command` call.
function readCommand(cursor: Cursor, platform: CommandPlatform): string {
  const line = readObject(cursor, commandRules(platform)).get('cmd');
  if (typeof line !== 'string') throw new Unaudited('key');
  return line;
}

// `tools.exec_command(<arguments>)`.
function readCall(cursor: Cursor, platform: CommandPlatform): string {
  cursor.name('tools');
  cursor.mark('.');
  cursor.name('exec_command', 'tool');
  cursor.mark('(');
  const line = readCommand(cursor, platform);
  cursor.mark(')');
  return line;
}

const isName = (token: Token | undefined, text: string) =>
  token?.kind === 'name' && token.text === text;
const isMark = (token: Token | undefined, text: string) =>
  token?.kind === 'mark' && token.text === text;

// Names a script may not give the result of its command: words of the language, and the two
// globals the audited forms rely on.
const RESERVED = new Set(
  (
    'await break case catch class const continue debugger default delete do else enum eval export ' +
    'extends false finally for function if implements import in instanceof interface let new null ' +
    'package private protected public return static super switch this throw true try typeof var ' +
    'void while with yield arguments tools text'
  ).split(' '),
);

// The two statement forms: `text(await <call>)` and `const|let <name> = await <call>; text(<name>)`,
// each with an optional final semicolon.
function readStatements(cursor: Cursor, platform: CommandPlatform): string {
  const first = cursor.peek();
  if (isName(first, 'text')) {
    cursor.next('statement');
    cursor.mark('(');
    cursor.name('await');
    const line = readCall(cursor, platform);
    cursor.mark(')');
    cursor.skip(';');
    cursor.end();
    return line;
  }
  if (isName(first, 'const') || isName(first, 'let')) {
    cursor.next('statement');
    const result = cursor.next('statement');
    if (result.kind !== 'name' || RESERVED.has(result.text)) throw new Unaudited('statement');
    cursor.mark('=');
    cursor.name('await');
    const line = readCall(cursor, platform);
    cursor.mark(';');
    cursor.name('text');
    cursor.mark('(');
    cursor.name(result.text);
    cursor.mark(')');
    cursor.skip(';');
    cursor.end();
    return line;
  }
  throw new Unaudited('statement');
}

// Another tool named anywhere in a script (`tools.<other>` or the tool list) is that reason, not a
// statement form.
function namesAnotherTool(tokens: readonly Token[]): boolean {
  return tokens.some(
    (token, index) =>
      isName(token, 'ALL_TOOLS') ||
      (isName(token, 'tools') &&
        isMark(tokens[index + 1], '.') &&
        !isName(tokens[index + 2], 'exec_command')),
  );
}

function audited(read: () => string): CommandAudit {
  try {
    return { kind: 'command', line: read() };
  } catch (error) {
    if (error instanceof Unaudited) return { kind: 'unaudited', reason: error.reason };
    throw error;
  }
}

// A code-mode script, as the client records it: an optional first-line pragma with integer
// settings, then exactly one of the two statement forms around one `exec_command` call.
export function auditScript(script: string, platform: CommandPlatform): CommandAudit {
  return audited(() => {
    const pragma = PRAGMA.exec(script);
    if (pragma !== null) checkPragma(pragma[1]!);
    const tokens = tokenize(pragma === null ? script : script.slice(pragma[0].length));
    if (namesAnotherTool(tokens)) throw new Unaudited('tool');
    return readStatements(new Cursor(tokens), platform);
  });
}

// The settings of the pragma: JSON, as the client reads them, and within it one object of the
// integer settings, each at most once.
function checkPragma(settings: string): void {
  try {
    JSON.parse(settings);
    const cursor = new Cursor(tokenize(settings));
    readObject(cursor, PRAGMA_RULES);
    cursor.end();
  } catch (error) {
    if (error instanceof Unaudited || error instanceof SyntaxError) throw new Unaudited('pragma');
    throw error;
  }
}

// The JSON arguments of a direct `exec_command` call: JSON, as the client reads them, and within it
// one object under the same allow-list. Text the client cannot read runs nothing and counts for
// nothing.
export function auditCommandArguments(text: string, platform: CommandPlatform): CommandAudit {
  return audited(() => {
    try {
      JSON.parse(text);
    } catch {
      throw new Unaudited('token');
    }
    const cursor = new Cursor(tokenize(text));
    const line = readCommand(cursor, platform);
    cursor.end();
    return line;
  });
}

// Whether the JSON arguments of another command tool carry an argument of the escalation family
// at their top level. Arguments that are no JSON object carry none.
export function hasEscalationArgument(text: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).some((key) => ESCALATION_ARGUMENTS.has(key))
  );
}
