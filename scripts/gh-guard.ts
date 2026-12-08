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
// It also keeps agents off the entrances that would merge or count without the pinned tooling
// (`docs/design/review-starter.md`): `temrax gate` (it enqueues through the platform with
// `--vcs github`), `temrax gate accept` (the approver's own act at a terminal) and `temrax review
// run` (it writes a verdict record the gate counts). A command segment (split at unquoted `;`,
// `&`, `|`, redirections, brackets and line breaks) whose first word is the Temrax CLI or a
// runner (`node`, `pnpm`, `npx`, a shell, ...) and in which a word naming the Temrax CLI is
// directly followed by `gate`, or by `review run`, is denied. Quoted text is one word, so a commit
// message that names the command passes. The merge goes through `scripts/pinned-gate.ts`, the
// review through `scripts/pinned-review.ts`; both run the pinned tool and pass. `temrax review
// status`, `route` and `verify` pass too.
//
// Output: nothing when the call may run; otherwise a PreToolUse decision `deny` with the reason as
// JSON on standard output, which both clients show to the agent while refusing the tool call. The
// exit code is 0 in both cases, because Codex runs the call anyway when a hook exits non-zero. An
// unreadable payload is denied too.
import { readFileSync } from 'node:fs';

const TAG = 'temrax gh guard';
const CHECKED_COMMAND = 'node scripts/checked-gh.ts';

// Characters that end a command segment outside quotes.
const SEGMENT_ENDS = new Set([';', '&', '|', '<', '>', '(', ')', '{', '}', '`', '\n', '\r']);
// Programs that run another program named by a later word: the CLI then appears inside the segment.
const RUNNERS = new Set([
  'node',
  'tsx',
  'bun',
  'deno',
  'npx',
  'pnpm',
  'npm',
  'yarn',
  'env',
  'command',
  'exec',
  'time',
  'nohup',
  'call',
  'start',
]);
// Shells: they run the command their later words form, and each later word may be a command line
// of its own (`bash -c "..."`).
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'pwsh', 'powershell', 'cmd']);
// The forms of the Temrax CLI program: the installed names (bare or as the last part of a path),
// and the entry file of a checkout or of the installed package.
const CLI_NAMES = new Set(['temrax', 'temrax.cmd', 'temrax.exe', 'temrax.ps1']);
const CLI_ENTRIES = ['/cli/src/main.ts', '/cli/dist/src/main.js', '/temrax/dist/src/main.js'];
// Quotation marks by family: PowerShell closes a quote with any mark of the family that opened it.
const DOUBLE_QUOTES = new Set([0x22, 0x201c, 0x201d, 0x201e, 0x201f]);
const SINGLE_QUOTES = new Set([0x27, 0x2018, 0x2019, 0x201a, 0x201b]);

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

/** The quotation family of a character: a straight or typographic double or single mark. */
function quoteFamily(char: string): ReadonlySet<number> | null {
  const code = char.codePointAt(0)!;
  if (DOUBLE_QUOTES.has(code)) return DOUBLE_QUOTES;
  if (SINGLE_QUOTES.has(code)) return SINGLE_QUOTES;
  return null;
}

/**
 * The command segments of a line as words: quotes removed (quoted text stays one word; a quote
 * opened by a straight or typographic mark closes with any mark of its family, as in PowerShell),
 * split at white space and, outside quotes, at the characters that end a segment.
 */
export function segmentsOf(line: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = '';
  let started = false;
  let quote: ReadonlySet<number> | null = null;
  const endWord = () => {
    if (started) words.push(word);
    word = '';
    started = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  for (const char of line) {
    const family = quoteFamily(char);
    if (quote !== null) {
      if (family === quote) quote = null;
      else word += char;
    } else if (family !== null) {
      quote = family;
      started = true;
    } else if (SEGMENT_ENDS.has(char)) {
      endSegment();
    } else if (/\s/u.test(char)) {
      endWord();
    } else {
      word += char;
      started = true;
    }
  }
  endSegment();
  return segments;
}

/** The lower-case program name of a word: its last path part without `.exe` or `.cmd`. */
function programName(word: string): string {
  const base = word.split(/[\\/]/u).at(-1)?.toLowerCase() ?? '';
  return base.replace(/\.(?:exe|cmd)$/u, '');
}

/**
 * Whether a word names the Temrax CLI: an installed name, bare, as a package specifier (scoped or
 * not, with a version or none) or as the last part of a path, or an entry file. A folder that is
 * merely called `temrax` matches too; the guard then refuses only when `gate` or `review run`
 * follows it, a cheap false positive.
 */
function isCliWord(word: string): boolean {
  const path = word.replaceAll('\\', '/').toLowerCase();
  if (CLI_ENTRIES.some((entry) => path.endsWith(entry) || path === entry.slice(1))) return true;
  const last = path.split('/').at(-1)!;
  // A version after `@` is no part of the name; an `@` that starts the part is a scope's.
  const at = last.indexOf('@', 1);
  return CLI_NAMES.has(at < 0 ? last : last.slice(0, at));
}

export type Entrance = 'gate' | 'review run';

/** The entrance a command line runs directly, if any. */
export function entranceOf(line: string, depth = 0): Entrance | undefined {
  for (const words of segmentsOf(line)) {
    const start = words.findIndex((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(word));
    if (start < 0) continue;
    const first = words[start]!;
    const program = programName(first);
    const shell = SHELLS.has(program);
    // A shell's later words may each be a command line of their own (`bash -c "..."`).
    if (shell && depth < 4)
      for (const inner of words.slice(start + 1)) {
        const found = entranceOf(inner, depth + 1);
        if (found !== undefined) return found;
      }
    if (!shell && !isCliWord(first) && !RUNNERS.has(program)) continue;
    for (let index = start; index < words.length; index += 1) {
      if (!isCliWord(words[index]!)) continue;
      const command = words[index + 1];
      if (command === 'gate') return 'gate';
      if (command === 'review' && words[index + 2] === 'run') return 'review run';
    }
  }
  return undefined;
}

/** The deny reason for a command line, or undefined when it may run. */
export function judgeCommandLine(line: string): string | undefined {
  if (looseWordsOf(line).some(isGhProgram)) {
    const words = simpleWordsOf(line);
    if (words === undefined || !isAllowedReadCall(words)) return blockMessage();
  }
  const entrance = entranceOf(line);
  return entrance === undefined ? undefined : entranceMessage(entrance);
}

function entranceMessage(entrance: Entrance): string {
  return entrance === 'gate'
    ? `${TAG}: agents do not run temrax gate or temrax gate accept directly. A merge goes through ` +
        `"node scripts/pinned-gate.ts" from the main worktree once the stage plan names the gate ` +
        `(before that "${CHECKED_COMMAND} pr submit"); an acceptance is the approver's own act at a ` +
        `terminal`
    : `${TAG}: agents do not run temrax review run directly: its record counts at the gate, so a ` +
        `review runs from the pinned tool through "node scripts/pinned-review.ts"`;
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
