// Client hook that blocks direct writing `gh` calls, so every platform text goes through
// `scripts/checked-gh.ts`. Claude Code and Codex call it before a shell tool runs (`PreToolUse`)
// with the tool call as JSON on standard input.
//
//   node scripts/gh-guard.ts < hook payload
//
// Blocked: `gh pr` and `gh issue` subcommands other than the read subcommands below, and `gh api`
// with a method other than GET or with fields or an input file. Read calls pass. The command line
// is split into words with shell quoting; a quoted word with spaces is read as a command line of its
// own as well, so `bash -c "gh pr create …"` is caught, and so is a quoted mention in an argument
// (fail closed; such a text belongs in a file anyway). This guards against direct calls by habit, not
// against a deliberate disguise such as an alias or a variable.
//
// Output: nothing when the call may run; otherwise a PreToolUse decision `deny` with the reason as
// JSON on standard output, which both clients show to the agent while refusing the tool call. The
// exit code is 0 in both cases. An unreadable payload is denied too.
import { readFileSync } from 'node:fs';

const TAG = 'temrax gh guard';
const CHECKED_COMMAND = 'node scripts/checked-gh.ts';

const READ_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['pr', new Set(['view', 'list', 'status', 'checks', 'diff', 'checkout'])],
  ['issue', new Set(['view', 'list', 'status'])],
]);

interface Word {
  readonly text: string;
  readonly quoted: boolean;
}

/** One simple command: its words up to the next separator. */
type Command = readonly Word[];

const SEPARATORS = new Set([';', '&', '|', '(', ')', '{', '}', '`', '\n', '\r']);
// Characters that continue a redirection operator: `>>`, `2>&1`, `>|`, `<<`.
const REDIRECTION_CHARACTERS = new Set(['<', '>', '&', '|']);
const QUOTES = new Set(['"', "'"]);

/**
 * Splits a command line into simple commands. Quotes group words; separators of the common shells
 * end a command. A redirection (`>file`, `2>&1`, `&>file`) does not end the command: only its
 * operand is left out, so options after it still belong to the command. Backslashes outside quotes
 * are kept, so Windows paths stay intact.
 */
export function splitCommands(line: string): Command[] {
  const commands: Word[][] = [[]];
  let current = '';
  let quoted = false;
  let inWord = false;
  let skipOperand = false;
  const endWord = (): void => {
    if (inWord && skipOperand) skipOperand = false;
    else if (inWord) commands.at(-1)?.push({ text: current, quoted });
    current = '';
    quoted = false;
    inWord = false;
  };
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] ?? '';
    if (QUOTES.has(character)) {
      const close = line.indexOf(character, index + 1);
      const end = close < 0 ? line.length : close;
      let part = line.slice(index + 1, end);
      if (character === '"') part = part.replace(/\\(["\\$`])/g, '$1');
      current += part;
      quoted = true;
      inWord = true;
      index = end;
    } else if (/\s/.test(character) && !SEPARATORS.has(character)) {
      endWord();
    } else if (isRedirection(line, index)) {
      endWord();
      while (REDIRECTION_CHARACTERS.has(line[index + 1] ?? '')) index += 1;
      skipOperand = true;
    } else if (SEPARATORS.has(character)) {
      endWord();
      skipOperand = false;
      commands.push([]);
    } else {
      current += character;
      inWord = true;
    }
  }
  endWord();
  return commands.filter((command) => command.length > 0);
}

function isRedirection(line: string, index: number): boolean {
  const character = line[index];
  return character === '<' || character === '>' || (character === '&' && line[index + 1] === '>');
}

function isGhProgram(word: string): boolean {
  const base = word.split(/[\\/]/).at(-1)?.toLowerCase() ?? '';
  return base === 'gh' || base === 'gh.exe';
}

const API_WRITE_LONG_OPTIONS = ['--field', '--raw-field', '--input'] as const;
// Short options of `gh api` that take a value; it may follow glued, with or without `=`.
const API_VALUE_SHORT_OPTIONS = new Set(['-f', '-F', '-X', '-H', '-q', '-t', '-p']);
const API_WRITE_SHORT_OPTIONS = new Set(['-f', '-F']);
// The persistent option of `gh pr` and `gh issue` that may stand before the subcommand.
const REPOSITORY_OPTIONS = new Set(['-R', '--repo']);

function shortOptionValue(argument: string): string {
  const value = argument.slice(2);
  return value.startsWith('=') ? value.slice(1) : value;
}

/**
 * `gh api` writes with a method other than GET, with fields or with an input file. A cluster of
 * short options (`-iF`) cannot be classified safely and counts as writing.
 */
function isWritingApiCall(args: readonly string[]): boolean {
  return args.some((argument, index) => {
    if (
      API_WRITE_LONG_OPTIONS.some(
        (option) => argument === option || argument.startsWith(`${option}=`),
      )
    ) {
      return true;
    }
    if (argument === '--method') return !isGet(args[index + 1]);
    if (argument.startsWith('--method=')) return !isGet(argument.slice('--method='.length));
    if (!/^-[^-]/.test(argument)) return false;
    const option = argument.slice(0, 2);
    if (API_WRITE_SHORT_OPTIONS.has(option)) return true;
    if (option === '-X')
      return !isGet(argument.length > 2 ? shortOptionValue(argument) : args[index + 1]);
    return argument.length > 2 && !API_VALUE_SHORT_OPTIONS.has(option);
  });
}

function isGet(method: string | undefined): boolean {
  return method?.toUpperCase() === 'GET';
}

/** Index of the first word that is not an option or the value of `-R`/`--repo`. */
function firstPositional(args: readonly string[]): number | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? '';
    if (!argument.startsWith('-')) return index;
    if (REPOSITORY_OPTIONS.has(argument)) index += 1;
  }
  return undefined;
}

/**
 * Returns the blocked call as `gh <group> <subcommand>`, or undefined when it may run. Options may
 * stand before the group (`gh --repo o/r pr create`) and before the subcommand.
 */
function blockedGhCall(args: readonly string[]): string | undefined {
  const groupIndex = firstPositional(args);
  if (groupIndex === undefined) return undefined;
  const group = args[groupIndex] ?? '';
  const options = args.slice(0, groupIndex);
  const rest = args.slice(groupIndex + 1);
  if (group === 'api') {
    return isWritingApiCall([...options, ...rest]) ? 'gh api (writing)' : undefined;
  }
  const reads = READ_SUBCOMMANDS.get(group);
  const subcommandIndex = firstPositional(rest);
  if (!reads || subcommandIndex === undefined) return undefined;
  const subcommand = rest[subcommandIndex] ?? '';
  return reads.has(subcommand) ? undefined : `gh ${group} ${subcommand}`;
}

/**
 * Every direct writing `gh` call in a command line, also inside quoted command lines. Line
 * continuations (Bash `\`, PowerShell backtick) are joined first. A backtick is read both as a
 * separator (Bash command substitution) and as nothing (PowerShell escape).
 */
export function findBlockedCalls(line: string): string[] {
  const joined = line.replace(/[\\`]\r?\n/g, ' ');
  const readings = [joined, joined.replaceAll('`', '')];
  return [...new Set(readings.flatMap((reading) => findBlockedInCommands(splitCommands(reading))))];
}

function findBlockedInCommands(commands: readonly Command[]): string[] {
  const blocked: string[] = [];
  for (const command of commands) {
    command.forEach((word, index) => {
      if (isGhProgram(word.text)) {
        const call = blockedGhCall(command.slice(index + 1).map((argument) => argument.text));
        if (call) blocked.push(call);
      }
      if (word.quoted && /\s/.test(word.text)) blocked.push(...findBlockedCalls(word.text));
    });
  }
  return blocked;
}

/**
 * The blocked calls of a hook payload. Both clients send the shell command as
 * `tool_input.command`, a command line; an argument vector is read as one command of quoted words.
 */
export function blockedCallsOfPayload(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null) throw new Error('payload is not an object');
  const input = (payload as { tool_input?: unknown }).tool_input;
  if (typeof input !== 'object' || input === null) return [];
  const command = (input as { command?: unknown }).command;
  if (typeof command === 'string') return findBlockedCalls(command);
  if (Array.isArray(command) && command.every((word) => typeof word === 'string')) {
    return findBlockedInCommands([command.map((text: string) => ({ text, quoted: true }))]);
  }
  return [];
}

export function blockMessage(call: string): string {
  const checked = call.startsWith('gh api')
    ? `${CHECKED_COMMAND} api …`
    : `${CHECKED_COMMAND} ${call.slice(3)} …`;
  return (
    `${TAG}: direct "${call}" is blocked: it would send a platform text without the text check. ` +
    `Use "${checked}" (bodies with --body-file) from the main worktree. Read calls such as ` +
    `"gh pr view", "gh pr list", "gh run list" and GET "gh api" stay allowed`
  );
}

/**
 * The decision both clients read from standard output. Codex treats a non-zero exit of a hook as a
 * failed hook and runs the tool call anyway, so a block is always this answer with exit code 0.
 */
export function denyDecision(reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

/** The deny reason for the payload `readPayload` returns, or undefined when the call may run. */
export function decide(readPayload: () => string): string | undefined {
  let blocked: string[];
  try {
    blocked = blockedCallsOfPayload(JSON.parse(readPayload()));
  } catch {
    return `${TAG}: the tool call could not be read; blocked (fail closed)`;
  }
  if (blocked.length === 0) return undefined;
  return [...new Set(blocked)].map(blockMessage).join('\n');
}

if (import.meta.main) {
  const reason = decide(() => readFileSync(0, 'utf8'));
  if (reason !== undefined) process.stdout.write(`${denyDecision(reason)}\n`);
}
