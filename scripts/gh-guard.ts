// Client hook that blocks direct writing `gh` calls, so every platform text goes through
// `scripts/checked-gh.ts`. Claude Code and Codex call it before a shell tool runs (`PreToolUse`)
// with the tool call as JSON on standard input.
//
//   node scripts/gh-guard.ts < hook payload
//
// The guard does not parse shell syntax: quoting, escapes, grouping, redirections and line
// continuations differ between Bash, PowerShell and cmd, and every parse rule is one more way to
// misread a command. It splits the whole command line into words at white space and at every quote,
// bracket, separator and redirection character, and judges the words as one set:
//
// - no word names the `gh` program: the call runs;
// - `pr` or `issue` and a writing subcommand of either (anything but the read subcommands below)
//   both occur: denied;
// - `api` and a writing option of `gh api` (a method other than GET, a field or an input file, a
//   short-option cluster it cannot read) both occur: denied.
//
// So a command line that only mentions such words next to `gh` is denied as well (fail closed; a
// text belongs in a file anyway). This guards against direct calls by habit, not against a
// deliberate disguise such as an alias or a variable.
//
// Output: nothing when the call may run; otherwise a PreToolUse decision `deny` with the reason as
// JSON on standard output, which both clients show to the agent while refusing the tool call. The
// exit code is 0 in both cases. An unreadable payload is denied too.
import { readFileSync } from 'node:fs';

const TAG = 'temrax gh guard';
const CHECKED_COMMAND = 'node scripts/checked-gh.ts';

const TEXT_GROUPS = ['pr', 'issue'] as const;
// The subcommands of `gh pr` and `gh issue` (gh 2.x) that only read or change the local checkout.
const READ_SUBCOMMANDS = new Set(['view', 'list', 'status', 'checks', 'diff', 'checkout']);
// Every other subcommand of `gh pr` and `gh issue` writes.
const WRITE_SUBCOMMANDS = new Set([
  'create',
  'edit',
  'comment',
  'review',
  'merge',
  'close',
  'reopen',
  'ready',
  'revert',
  'update-branch',
  'lock',
  'unlock',
  'delete',
  'develop',
  'pin',
  'unpin',
  'transfer',
]);
const API_WRITE_LONG_OPTIONS = ['--field', '--raw-field', '--input'] as const;
// Short options of `gh api`: `i` is a flag; `H`, `q`, `t`, `p` take the rest of the word as value.
const API_FLAG_LETTERS = new Set(['i']);
const API_VALUE_LETTERS = new Set(['H', 'q', 't', 'p']);
const API_WRITE_LETTERS = new Set(['f', 'F']);

// White space and every character that quotes, groups, separates or redirects in a common shell.
const WORD_BOUNDARY = /[\s"'`;&|(){}<>,]+/;

/** All words of a command line, without any shell structure. */
export function wordsOf(line: string): string[] {
  return line.split(WORD_BOUNDARY).filter((word) => word !== '');
}

function isGhProgram(word: string): boolean {
  const base = word.split(/[\\/]/).at(-1)?.toLowerCase() ?? '';
  return base === 'gh' || base === 'gh.exe';
}

function isGet(method: string | undefined): boolean {
  return method?.replace(/^=/, '').toUpperCase() === 'GET';
}

/** Reads a short-option word of `gh api` letter by letter, as gh does with a cluster. */
function isWritingShortOption(word: string, next: string | undefined): boolean {
  const letters = word.slice(1);
  for (let index = 0; index < letters.length; index += 1) {
    const letter = letters[index] ?? '';
    if (API_FLAG_LETTERS.has(letter)) continue;
    if (API_VALUE_LETTERS.has(letter)) return false;
    if (letter === 'X') return !isGet(index + 1 < letters.length ? letters.slice(index + 1) : next);
    return true; // a field option, or a letter gh api does not know: cannot be judged safely
  }
  return false;
}

function isWritingApiWord(word: string, next: string | undefined): boolean {
  if (API_WRITE_LONG_OPTIONS.some((option) => word === option || word.startsWith(`${option}=`))) {
    return true;
  }
  if (word === '--method') return !isGet(next);
  if (word.startsWith('--method=')) return !isGet(word.slice('--method='.length));
  if (/^-[^-]/.test(word)) return isWritingShortOption(word, next);
  return false;
}

function writesThroughApi(words: readonly string[]): boolean {
  return words.some((word, index) => isWritingApiWord(word, words[index + 1]));
}

/** Every direct writing `gh` call the words of a command line could make. */
function blockedCallsOfWords(words: readonly string[]): string[] {
  if (!words.some(isGhProgram)) return [];
  const blocked: string[] = [];
  const groups = TEXT_GROUPS.filter((group) => words.includes(group));
  const writing = words.filter((word) => WRITE_SUBCOMMANDS.has(word));
  for (const group of groups) {
    for (const subcommand of new Set(writing)) blocked.push(`gh ${group} ${subcommand}`);
  }
  if (words.includes('api') && writesThroughApi(words)) blocked.push('gh api (writing)');
  return blocked;
}

/** Every direct writing `gh` call a command line could make. */
export function findBlockedCalls(line: string): string[] {
  return blockedCallsOfWords(wordsOf(line));
}

/**
 * The blocked calls of a hook payload. Both clients send the shell command as
 * `tool_input.command`, a command line; an argument vector is judged by the words of all its parts.
 */
export function blockedCallsOfPayload(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null) throw new Error('payload is not an object');
  const input = (payload as { tool_input?: unknown }).tool_input;
  if (typeof input !== 'object' || input === null) return [];
  const command = (input as { command?: unknown }).command;
  if (typeof command === 'string') return findBlockedCalls(command);
  if (Array.isArray(command) && command.every((word) => typeof word === 'string')) {
    return blockedCallsOfWords(command.flatMap((part: string) => wordsOf(part)));
  }
  return [];
}

export function blockMessage(call: string): string {
  const checked = call.startsWith('gh api')
    ? `${CHECKED_COMMAND} api …`
    : `${CHECKED_COMMAND} ${call.slice(3)} …`;
  return (
    `${TAG}: direct "${call}" is blocked: it would send a platform text without the text check. ` +
    `Use "${checked}" (bodies with --body-file) from the main worktree, in a command line of its ` +
    `own. Read calls such as "gh pr view", "gh pr list", "gh run list" and GET "gh api" stay allowed`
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
