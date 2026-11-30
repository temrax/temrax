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
const API_WRITE_OPTIONS = ['-f', '-F', '--field', '--raw-field', '--input'] as const;
const API_METHOD_OPTIONS = ['-X', '--method'] as const;

interface Word {
  readonly text: string;
  readonly quoted: boolean;
}

/** One simple command: its words up to the next separator. */
type Command = readonly Word[];

const SEPARATORS = new Set([';', '&', '|', '(', ')', '{', '}', '<', '>', '`', '\n', '\r']);
const QUOTES = new Set(['"', "'"]);

/**
 * Splits a command line into simple commands. Quotes group words; separators of the common shells
 * end a command. Backslashes outside quotes are kept, so Windows paths stay intact.
 */
export function splitCommands(line: string): Command[] {
  const commands: Word[][] = [[]];
  let current = '';
  let quoted = false;
  let inWord = false;
  const endWord = (): void => {
    if (inWord) commands.at(-1)?.push({ text: current, quoted });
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
    } else if (SEPARATORS.has(character)) {
      endWord();
      commands.push([]);
    } else {
      current += character;
      inWord = true;
    }
  }
  endWord();
  return commands.filter((command) => command.length > 0);
}

function isGhProgram(word: string): boolean {
  const base = word.split(/[\\/]/).at(-1)?.toLowerCase() ?? '';
  return base === 'gh' || base === 'gh.exe';
}

function hasOption(args: readonly string[], options: readonly string[]): boolean {
  return args.some((argument) =>
    options.some(
      (option) =>
        argument === option ||
        argument.startsWith(`${option}=`) ||
        (!option.startsWith('--') && argument.startsWith(option) && argument.length > 2),
    ),
  );
}

/** The method `gh api` uses; GET unless an option names another one. */
function apiMethods(args: readonly string[]): string[] {
  const methods: string[] = [];
  args.forEach((argument, index) => {
    for (const option of API_METHOD_OPTIONS) {
      if (argument === option) methods.push(args[index + 1] ?? '');
      else if (argument.startsWith(`${option}=`)) methods.push(argument.slice(option.length + 1));
      else if (option === '-X' && argument.startsWith('-X')) methods.push(argument.slice(2));
    }
  });
  return methods;
}

function isWritingApiCall(args: readonly string[]): boolean {
  if (hasOption(args, API_WRITE_OPTIONS)) return true;
  return apiMethods(args).some((method) => method.toUpperCase() !== 'GET');
}

/** Returns the blocked call as `gh <group> <subcommand>`, or undefined when it may run. */
function blockedGhCall(args: readonly string[]): string | undefined {
  const [group, subcommand] = args;
  if (group === 'api') return isWritingApiCall(args.slice(1)) ? 'gh api (writing)' : undefined;
  const reads = group === undefined ? undefined : READ_SUBCOMMANDS.get(group);
  if (!reads || subcommand === undefined || subcommand.startsWith('-')) return undefined;
  return reads.has(subcommand) ? undefined : `gh ${group} ${subcommand}`;
}

/** Every direct writing `gh` call in a command line, also inside quoted command lines. */
export function findBlockedCalls(line: string): string[] {
  return findBlockedInCommands(splitCommands(line));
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
    `"gh pr view", "gh pr list", "gh run list" and GET "gh api" stay allowed.`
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

function decide(payloadText: string): string | undefined {
  let blocked: string[];
  try {
    blocked = blockedCallsOfPayload(JSON.parse(payloadText));
  } catch {
    return `${TAG}: the tool call could not be read; blocked (fail closed)`;
  }
  if (blocked.length === 0) return undefined;
  return [...new Set(blocked)].map(blockMessage).join('\n');
}

if (import.meta.main) {
  const reason = decide(readFileSync(0, 'utf8'));
  if (reason !== undefined) process.stdout.write(`${denyDecision(reason)}\n`);
}
