// Client hook that keeps agents from writing to GitHub with `gh` directly, so every platform text
// goes through `scripts/checked-gh.ts`. Claude Code and Codex call it before a shell tool runs
// (`PreToolUse`) with the tool call as JSON on standard input.
//
//   node scripts/gh-guard.ts < hook payload
//
// Threat model: the guard prevents accidental direct writes by agents. It is not a boundary
// against a deliberate bypass (another tool such as curl, a script, an alias); the protection that
// matters is the checked command with its text check.
//
// It is an allow list. A command line that mentions `gh` (a word naming the `gh` program, after
// splitting at white space, quotes, brackets, separators and redirections) runs only when the whole
// line is exactly one simple `gh` call of a short list of read forms:
//
//   gh pr view|list|checks|diff …   gh issue view|list …   gh run list|view …   gh auth status
//   gh api <endpoint> [read options]   (no method option other than GET, no field, no input file)
//
// "Simple" means plain words and quoted words without quotes, escapes or variables inside: no
// pipe, chain, redirection, substitution, continuation or grouping. Everything else that mentions
// `gh` is denied with a message that names the checked command. A refused harmless call is a cheap
// false positive.
//
// Output: nothing when the call may run; otherwise a PreToolUse decision `deny` with the reason as
// JSON on standard output, which both clients show to the agent while refusing the tool call. The
// exit code is 0 in both cases, because Codex runs the call anyway when a hook exits non-zero. An
// unreadable payload is denied too.
import { readFileSync } from 'node:fs';

const TAG = 'temrax gh guard';
const CHECKED_COMMAND = 'node scripts/checked-gh.ts';

// White space and every character that quotes, groups, separates or redirects in a common shell.
// PowerShell also quotes with typographic quotation marks.
const WORD_BOUNDARY = /[\s"'`;&|(){}<>,\u2018-\u201F]+/;
// A simple command line is plain ASCII: no typographic quotes, no look-alike characters.
const PLAIN_ASCII = /^[\x20-\x7E\t]*$/;
// One plain word, or one quoted word with no quote, escape, variable or line break inside.
const SIMPLE_WORD = /^(?:[A-Za-z0-9._/:=,@+%-]+|'[^'\\`$\r\n]*'|"[^"\\`$\r\n]*")$/;

// The read forms: group and subcommand, and whether options may follow.
const READ_FORMS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['pr', new Set(['view', 'list', 'checks', 'diff'])],
  ['issue', new Set(['view', 'list'])],
  ['run', new Set(['list', 'view'])],
]);
// Read options of `gh api`; the value options take the next word.
const API_VALUE_OPTIONS = new Set(['--jq', '-q', '--header', '-H', '--hostname', '--cache']);
const API_FLAG_OPTIONS = new Set(['--paginate', '--slurp', '--include', '-i', '--silent']);
const API_METHOD_OPTIONS = new Set(['--method', '-X']);

/** Words of a command line without any shell structure, used only to see whether `gh` occurs. */
function looseWordsOf(line: string): string[] {
  return line.split(WORD_BOUNDARY).filter((word) => word !== '');
}

function isGhProgram(word: string): boolean {
  const base = word.split(/[\\/]/).at(-1)?.toLowerCase() ?? '';
  return base === 'gh' || base === 'gh.exe';
}

/** The words of a line that is one simple command, unquoted; undefined for anything else. */
function simpleWordsOf(line: string): string[] | undefined {
  if (!PLAIN_ASCII.test(line)) return undefined;
  const words = line.trim().split(/[ \t]+/);
  if (!words.every((word) => SIMPLE_WORD.test(word))) return undefined;
  return words.map((word) => (/^['"]/.test(word) ? word.slice(1, -1) : word));
}

function isLongOptionWithValue(word: string, options: ReadonlySet<string>): boolean {
  const separator = word.indexOf('=');
  return word.startsWith('--') && separator > 0 && options.has(word.slice(0, separator));
}

/** `gh api` with one endpoint and read options only. */
function isReadApiCall(args: readonly string[]): boolean {
  let endpoints = 0;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? '';
    if (!word.startsWith('-')) {
      endpoints += 1;
    } else if (API_FLAG_OPTIONS.has(word) || isLongOptionWithValue(word, API_VALUE_OPTIONS)) {
      continue;
    } else if (API_VALUE_OPTIONS.has(word)) {
      if (args[index + 1] === undefined) return false;
      index += 1;
    } else if (API_METHOD_OPTIONS.has(word)) {
      if (args[index + 1] !== 'GET') return false;
      index += 1;
    } else if (word !== '--method=GET') {
      return false;
    }
  }
  return endpoints === 1;
}

/** Whether the words are exactly one allowed read call of `gh`. */
export function isAllowedReadCall(words: readonly string[]): boolean {
  const [program, group, subcommand, ...rest] = words;
  if (program !== 'gh' && program !== 'gh.exe') return false;
  if (group === 'api') return isReadApiCall(words.slice(2));
  if (group === 'auth') return subcommand === 'status' && rest.length === 0;
  const reads = group === undefined ? undefined : READ_FORMS.get(group);
  return reads !== undefined && subcommand !== undefined && reads.has(subcommand);
}

/** The deny reason for a command line, or undefined when it may run. */
export function judgeCommandLine(line: string): string | undefined {
  if (!looseWordsOf(line).some(isGhProgram)) return undefined;
  const words = simpleWordsOf(line);
  if (words !== undefined && isAllowedReadCall(words)) return undefined;
  return blockMessage();
}

function blockMessage(): string {
  return (
    `${TAG}: this command line uses gh in a way the guard does not allow. Agents write to GitHub ` +
    `only through "${CHECKED_COMMAND} <verb> …" (pr create, pr edit, pr comment, pr review, ` +
    `pr ready, pr update-branch, pr merge, pr submit, issue create, issue comment), run from the main worktree in a line of ` +
    `its own. Allowed directly are single read calls without pipes or chains: gh pr view|list|` +
    `checks|diff, gh issue view|list, gh run list|view, gh auth status, and gh api <endpoint> ` +
    `with --jq, --paginate, --header or -X GET`
  );
}

/**
 * The command line of a hook payload. Both clients send the shell command as `tool_input.command`;
 * an argument vector is joined with spaces, so it is judged like the line it stands for.
 */
export function commandLineOfPayload(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) throw new Error('payload is not an object');
  const input = (payload as { tool_input?: unknown }).tool_input;
  if (typeof input !== 'object' || input === null) return undefined;
  const command = (input as { command?: unknown }).command;
  if (typeof command === 'string') return command;
  if (Array.isArray(command) && command.every((word) => typeof word === 'string')) {
    return command.join(' ');
  }
  return undefined;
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
  let line: string | undefined;
  try {
    line = commandLineOfPayload(JSON.parse(readPayload()));
  } catch {
    return `${TAG}: the tool call could not be read; blocked (fail closed)`;
  }
  return line === undefined ? undefined : judgeCommandLine(line);
}

if (import.meta.main) {
  const reason = decide(() => readFileSync(0, 'utf8'));
  if (reason !== undefined) process.stdout.write(`${denyDecision(reason)}\n`);
}
