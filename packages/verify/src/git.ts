// Git is the authority for commits, trees, refs and objects. Verification runs an allow-listed set
// of plumbing subcommands with an argument vector built here, from a Git executable named by its
// full path, with literal pathspecs and no hooks, file-system monitor, replace objects, lazy fetch
// or transport. Only the read of the two checkout settings sees user and system configuration.
// Admission checks repository configuration before anything else. Only keys that
// start no program and move no path are allowed.
import { parseGithubOrigin } from './github-origin.ts';
import { versionDiff } from './version-diff.ts';
import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  symlink,
  rm,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { once, whileChanging, type AnswerKind } from '@temrax/core';
import { disposableFolder } from '@temrax/supervisor/host';
import { fileURLToPath } from 'node:url';
import {
  checkoutDifference,
  fileBlobDigest,
  gitBlobDigest,
  retryWindowsBusy,
  type TreeDifference,
} from './checkout.ts';
import { indexBytes, isPlainIndex, stagedTree, untrackedBeside } from './checkout-index.ts';
import { VerifyRefusal } from './refusal.ts';

export { gitBlobDigest };

/** A repository and the Git executable (a full path, never searched for) that reads it. */
export interface GitRepository {
  readonly repository: string;
  readonly git: string;
  /** Initialized checkout behind a private merge copy. */
  readonly moduleSource?: string;
}

const moduleStores = new WeakMap<GitRepository, string>();
const verifiedModuleBlobs = new WeakMap<GitRepository, Map<string, string>>();

const subcommands: ReadonlySet<string> = new Set([
  'config',
  'rev-parse',
  'cat-file',
  'ls-tree',
  'read-tree',
  'diff-index',
  'ls-files',
  'check-ignore',
  'merge-base',
  'merge-tree',
  'rev-list',
  'diff-tree',
  'check-ref-format',
  'symbolic-ref',
  'for-each-ref',
  'hash-object',
  'mktree',
  'commit-tree',
  'update-ref',
]);
// Paths that can never exist, on every platform: their parent is this module's own file in the
// trusted installation (on Windows `/dev/null/...` would be an ordinary path on the current drive).
const moduleFile = fileURLToPath(import.meta.url);
/** A hooks folder that never exists: `update-ref` never starts the repository's own hooks. */
export const noHooksPath = join(moduleFile, 'no-hooks');
/** A graft file that never exists: `info/grafts` cannot add parents to a commit. */
export const noGraftsPath = join(moduleFile, 'no-grafts');
/** An excludes file that never exists: `check-ignore` never reads user or system exclude files. */
const noExcludesPath = join(moduleFile, 'no-excludes');
// A fixed, visibly invented identity: an approval commit names no person.
const identity = {
  GIT_AUTHOR_NAME: 'Temrax verify',
  GIT_AUTHOR_EMAIL: 'verify@temrax.invalid',
  GIT_COMMITTER_NAME: 'Temrax verify',
  GIT_COMMITTER_EMAIL: 'verify@temrax.invalid',
};

/**
 * The default environment for Git plumbing: no inherited `GIT_` variable, no user or system
 * configuration, no replace objects, grafts, lazy fetch or transport, literal pathspecs, the fixed
 * identity. The CLI's worktree commands run in it too.
 */
export function gitEnvironment(): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  return {
    ...inherited,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: noGraftsPath,
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    ...identity,
  };
}

/** The settings every Git of verification is started with, before its subcommand. */
export const gitSettings: readonly string[] = [
  '-c',
  'protocol.allow=never',
  '-c',
  `core.hooksPath=${noHooksPath}`,
  '-c',
  'core.fsmonitor=false',
  // Keep Git's untracked listing case-sensitive. Ignored names need a separate check on disk.
  '-c',
  'core.ignorecase=false',
  // Commits are read from their objects, never from a commit-graph file that could name
  // other parents.
  '-c',
  'core.commitGraph=false',
  // Never read an excludes file configured outside the repository's `.gitignore` files.
  '-c',
  `core.excludesFile=${noExcludesPath}`,
  // Temrax's own checkouts and inspections on Windows must handle paths beyond MAX_PATH without
  // editing the repository's or user's Git configuration.
  ...(process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []),
];

export interface GitAnswer {
  readonly code: number;
  readonly stdout: Buffer;
}

/**
 * Runs one allowed subcommand; a nonzero exit is returned, a failure to run throws. `index` names
 * a temporary index file of this module in place of the repository's index.
 */
export function runGit(
  target: GitRepository,
  args: readonly string[],
  input?: Uint8Array,
  index?: string,
): Promise<GitAnswer> {
  if (!isAbsolute(target.git) || !isAbsolute(target.repository))
    return Promise.reject(new VerifyRefusal('unresolvable_source'));
  if (!subcommands.has(args[0] ?? ''))
    return Promise.reject(new TypeError('Git subcommand not allowed'));
  const env = gitEnvironment();
  if (index !== undefined) env.GIT_INDEX_FILE = index;
  const ask = () => executeGit(target, args, env, input);
  return args[0] === 'update-ref' ? whileChanging(ask) : ask();
}

const succeeded = ({ code }: GitAnswer): boolean => code === 0;
/** Git answers 1 for "no": no such setting or ref, no ancestor, no common history. */
const decided = ({ code }: GitAnswer): boolean => code === 0 || code === 1;

/** Asks Git once in a command. Every use still checks the raw answer as if it were new. */
function askOnce(
  kind: AnswerKind,
  target: GitRepository,
  args: readonly string[],
  input: Buffer | undefined,
  isFound: (answer: GitAnswer) => boolean,
): Promise<GitAnswer> {
  const { git, repository } = target;
  const place = [git, repository, moduleStores.get(target) ?? null, gitEnvironment()];
  const question = [...gitSettings, ...args];
  return once(
    kind,
    ['verify git', ...place, question, input?.toString('latin1') ?? null],
    () => runGit(target, args, input),
    isFound,
  );
}

/**
 * An answer about objects. Behind full IDs it cannot change, so a command asks once. A name, like
 * `HEAD`, can come to mean something else and is asked about every time.
 */
export function askObjects(
  target: GitRepository,
  objects: readonly string[],
  args: readonly string[],
  input?: Buffer,
  isFound = succeeded,
): Promise<GitAnswer> {
  return objects.every((object) => objectIdPattern.test(object))
    ? askOnce('lasting', target, args, input, isFound)
    : runGit(target, args, input);
}

/**
 * An answer about the repository itself, which holds until the command or the project changes
 * something. Never for `HEAD`, the working tree, the index or untracked files.
 */
function askRepository(
  target: GitRepository,
  args: readonly string[],
  isFound = succeeded,
): Promise<GitAnswer> {
  return askOnce('live', target, args, undefined, isFound);
}

function requiredText(answer: GitAnswer): string {
  if (answer.code !== 0) throw new VerifyRefusal('git_failed');
  return decodeText(answer.stdout);
}

// The general entry point above remains allow-listed. Only the private repository
// used for check-in can run update-index with the fixed options in checkout.ts.
function executeGit(
  target: GitRepository,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  input?: Uint8Array,
): Promise<GitAnswer> {
  const directory = moduleStores.get(target);
  if (directory) {
    env.GIT_DIR = directory;
    env.GIT_WORK_TREE = target.repository;
  }
  return new Promise((resolve, reject) => {
    const child = execFile(
      target.git,
      [...gitSettings, ...args],
      {
        cwd: target.repository,
        env,
        windowsHide: true,
        encoding: 'buffer',
        maxBuffer: 256 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error && (typeof error.code !== 'number' || error.signal)) {
          reject(new VerifyRefusal('git_failed'));
          return;
        }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout });
      },
    );
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      // Git ended before it read its input, which macOS also calls ENOTCONN. Its exit code decides.
      if (error.code !== 'EPIPE' && error.code !== 'ENOTCONN')
        reject(new VerifyRefusal('git_failed'));
    });
    child.stdin?.end(input ?? new Uint8Array());
  });
}

/** A literal hint for an unreported criterion. A bare word in the source tells us nothing. */
export async function reportsName(
  target: GitRepository,
  commit: string,
  name: string,
): Promise<boolean> {
  return (await searchReports(target, commit, name, '-q')).code === 0;
}

async function searchReports(
  target: GitRepository,
  commit: string,
  name: string,
  output: '-q' | '-z',
) {
  if (!isAbsolute(target.git) || !isAbsolute(target.repository))
    throw new VerifyRefusal('unresolvable_source');
  if (!objectIdPattern.test(commit) || !/^[a-z][a-z0-9_-]{0,63}$/u.test(name))
    throw new VerifyRefusal('git_failed');
  const result = await executeGit(
    target,
    [
      'grep',
      output,
      '--no-color',
      '-I',
      '-F',
      '--no-textconv',
      '--no-recurse-submodules',
      '-e',
      "'" + name + "'",
      '-e',
      '"' + name + '"',
      '-e',
      '`' + name + '`',
      '-e',
      name + '=',
      ...(output === '-z' ? ['-e', name + ' ='] : []),
      commit,
      '--',
    ],
    gitEnvironment(),
  );
  if (result.code !== 0 && result.code !== 1) throw new VerifyRefusal('git_failed');
  return result;
}

const quotes = ["'", '"', '`'] as const;
const writing = /TEMRAX_PROOF|append|write|\bf?puts?\b|put_contents|print|\becho\b|<<|\.test\(/iu;
const interpPrefix = /(?:^|[^\w$])(?:[rR]?[fF]|[fF][rR]|[@$]\$|\$@?|[sS])$/u;
const quotedString =
  /(['"`])((?:[$#]\{(?:\s*"(?:\\.|[^"\\])*"\s*|\s*'(?:\\.|[^'\\])*'\s*|[^}"'`;,\r\n]*)\}|\{\s*'(?:\\.|[^'\\])*'\s*\}|\\\((?:\s*"(?:\\.|[^"\\])*"\s*|[^)"'\r\n]*)\)|\\(?:[\s\S]|$)|(?!\1)[^\\])*)(\1|$)/gu;
const trimSpaces = (value: string) => value.replace(/^ +| +$/gu, '');
const skipFile = (file: string, line: string) =>
  (/\.(?:md|mdx|rst|adoc|txt|csv|snap)$/iu.test(file) && !/(?:^|\/)CMakeLists\.txt$/u.test(file)) ||
  (/\.(?:json|ya?ml|toml)$/iu.test(file) && !line.includes('TEMRAX_PROOF'));

function escapePattern(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function escapedText(value: string, quote: string) {
  return value.replaceAll('\\', '\\\\').replaceAll(quote, '\\' + quote);
}

function literalText(value: string, quote: string) {
  return escapePattern(escapedText(value, quote));
}

function quoted(value: string, pad = '') {
  return '(?:' + quotes.map((q) => q + pad + literalText(value, q) + pad + q).join('|') + ')';
}

function joinedOperand(tail: string) {
  const suffix = tail.trimStart();
  const operator = /^(?:\+{1,2}|<<|<>|&|\.\.|\.(?!\w+\s*\())\s*/u.exec(suffix);
  if (operator) return suffix.slice(operator[0].length);
  // Python and C/C++ also concatenate adjacent quoted strings without an operator.
  return /^['"]/u.test(suffix) ? suffix : null;
}

function startsNewLine(operand: string) {
  return /^(?:['"`] *(?:\\r)?\\n|(?:(?:os\.)?EOL|os\.linesep|PHP_EOL|Environment\.NewLine|(?:std::)?endl)\b|(?:System\.)?lineSeparator\s*\(\s*\))/u.test(
    operand,
  );
}

// A complete quoted value stays fixed unless a joined suffix can still change it.
function endsValue(tail: string) {
  const next = joinedOperand(tail);
  return next === null || startsNewLine(next);
}

// A comma can join output in a list ("name=", 2, suffix) or separate call
// arguments ("name=" + 2, flags). Only the first form can add to the value.
function fixedOperand(tail: string, expected: string, bare: boolean) {
  const suffix = tail.trimStart();
  const list = suffix.startsWith(',');
  let operand = list ? suffix.slice(1).trimStart() : joinedOperand(suffix);
  if (!operand) return false;
  const wrap = /^(?:String|str|fmt\.Sprint)?\s*\(\s*/u.exec(operand);
  if (wrap) operand = operand.slice(wrap[0].length);

  const endsOperand = (rest: string) => {
    let next = rest.trimStart();
    if (wrap && !next.startsWith(')')) return false;
    if (wrap) next = next.slice(1).trimStart();
    if (list && next.startsWith(',')) {
      const argument = next.slice(1).trimStart();
      // Python print options are separate from the positional values.
      return /^(?:sep|end|file|flush)\s*=(?!=)/u.test(argument) || startsNewLine(argument);
    }
    return endsValue(next);
  };
  for (const quote of quotes) {
    const body = operand.startsWith(quote) ? operand.slice(1).replace(/^ +/u, '') : null;
    const text = escapedText(expected, quote);
    if (body === null || !body.startsWith(text)) continue;
    const rest = body.slice(text.length).replace(/^ +/u, '');
    return (
      (!wrap && /^(?:\\r)?\\n/u.test(rest)) ||
      (rest.startsWith(quote) && endsOperand(rest.slice(1)))
    );
  }
  if (!bare || !operand.startsWith(expected)) return false;
  const rest = operand.slice(expected.length).trimStart();
  // A bare number must end here. A longer number or an arithmetic expression stays free.
  return (/^(?:[,;)}\]]|$)/u.test(rest) || joinedOperand(rest) !== null) && endsOperand(rest);
}

// A quoted write can contain several name=value lines. Consume escaped backslashes
// in pairs so that a literal backslash followed by n never starts a new entry.
function* literalReports(line: string, name: string, expect: string, bare: boolean, ph: RegExp[]) {
  const writes = writing.test(line);
  const strings = new RegExp(quotedString);
  for (let match: RegExpExecArray | null; (match = strings.exec(line));) {
    const quote = match[1]!;
    const body = match[2]!;
    if (!match[3]) strings.lastIndex = match.index + 1;
    if (!body.includes(name)) continue;
    // In expect(print(x)).toBe("name=value"), only the comparison text is a weak literal.
    const hasWord = writes && !/\)\s*\.\s*toBe\s*\(\s*$/u.test(line.slice(0, match.index));
    const before = line.slice(Math.max(0, match.index - 3), match.index);
    if (!match[3] && quote !== '`' && !before.endsWith('@') && !before.endsWith(quote + quote))
      continue;
    let start = 0;
    for (const end of body.matchAll(/\\\\|(?:\\r)?\\n|$/gu)) {
      if (end[0] === '\\\\') continue;
      const entry = body.slice(start, end.index);
      const eq = entry.indexOf('=');
      if (eq >= 0 && trimSpaces(entry.slice(0, eq)) === name) {
        const endsLine = end[0] !== '' || !match[3];
        const val = trimSpaces(entry.slice(eq + 1));
        const tail = line.slice(match.index + match[0].length);
        const fixedText = escapedText(expect, quote);
        const prefixed = interpPrefix.test(before);
        const same = val === fixedText || ph[0]!.test(val) || (prefixed && ph[1]!.test(val));
        const ok = endsLine
          ? same
          : val === ''
            ? fixedOperand(tail, expect, bare)
            : same && endsValue(tail);
        const computed =
          !ok && (val === '' ? joinedOperand(tail) !== null : /\{[^{}]*\}|\\\(|\$\w/u.test(val));
        // A format alone could be an example. A variable supplies the reported value here.
        const formatted =
          /^%[sdf]$/u.test(val) &&
          (/^\s*%\s*[a-z_]\w*\s*$/iu.test(tail) ||
            (/\bString\.format\(\s*$/u.test(line.slice(0, match.index)) &&
              /^\s*,\s*[a-z_]\w*\s*\)/iu.test(tail)));
        yield [ok && !formatted, endsLine || hasWord || computed || formatted] as const;
      }
      start = end.index + end[0].length;
    }
  }
}

// Latin-1 maps each byte to one character until the file and comment filters have run.
function* reportLines(data: Buffer, commit: string) {
  for (let start = 0; start < data.length;) {
    const sep = data.indexOf(0, start);
    const lf = data.indexOf(10, sep + 1);
    if (sep < 0 || lf < 0) return;
    const file = data.toString('latin1', start + commit.length + 1, sep);
    for (const row of data.toString('latin1', sep + 1, lf).split('\r')) {
      if (skipFile(file, row)) continue;
      let code = row;
      if (/^\s*\/\*.*\*\/\s*$/u.test(row)) {
        // Two separate notes may bracket a report. Keep only a clear writing position
        // between them, never a quoted example in either note or a bare assertion.
        const start = row.indexOf('*/') + 2;
        const end = row.indexOf('/*', start);
        if (end < 0 || row.indexOf('*/', end) !== row.lastIndexOf('*/')) continue;
        code = row.slice(start, end);
        if (
          !writing.test(code) &&
          !/\b(?:Attr|publishEntry|record_property|annotate)\s*\(/u.test(code)
        )
          continue;
      }
      if (/^\s*(?:\/\/|#|\*(?:\s|\/|$))/u.test(code)) continue;
      const bytes = Buffer.from(code, 'latin1');
      yield isUtf8(bytes) ? bytes.toString('utf8') : code;
    }
    start = lf + 1;
  }
}

/**
 * Read only a reporting position. A test title or a number elsewhere in the call proves nothing.
 * These common single-line forms miss values behind variables and do not parse the language.
 */
export async function reportsFixedValue(
  target: GitRepository,
  commit: string,
  name: string,
  expected: string,
): Promise<boolean> {
  const { stdout } = await searchReports(target, commit, name, '-z');

  const key = quoted(name);
  const bare = /^(?:-?\d+(?:\.\d+)?|true|false|True|False)$/u.test(expected);
  const qv = quoted(expected, ' *');
  const v = bare ? `(?:${qv}|${escapePattern(expected)})` : qv;
  const expr = `(?:${v}|\\(\\s*${v}\\s*\\)|(?:String|str|fmt\\.Sprint)\\s*\\(\\s*${v}\\s*\\)|(?:''|"")\\s*\\+\\s*${v})`;
  const property = new RegExp(
    `\\b(?:(?:Attr|publishEntry)\\s*\\(\\s*|record_property\\s*\\(\\s*(?:name\\s*=\\s*)?)${key}\\s*,`,
    'gu',
  );
  const lastValue = new RegExp(`^\\s*(?:value\\s*=\\s*)?${expr}\\s*(?:,\\s*)?\\)`, 'u');
  const secondName = new RegExp(',\\s*' + key + '\\s*[,)]', 'u');
  const annotation = new RegExp('^\\s*' + expr + '\\s*' + secondName.source, 'u');
  const ph = [
    new RegExp(`^(?:(?:\\$\\{|#\\{)\\s*${v}\\s*\\}|\\\\\\(\\s*${v}\\s*\\))$`, 'u'),
    new RegExp(`^\\{\\s*${v}\\s*\\}$`, 'u'),
  ];
  const soloName = new RegExp(key, 'u');
  let found = false;
  let weak = 0;
  let solo = false;
  for (const line of reportLines(stdout, commit)) {
    if (soloName.test(line)) solo = true;
    for (const match of line.matchAll(property)) {
      if (!lastValue.test(line.slice(match.index + match[0].length))) return false;
      found = true;
    }
    for (const [fixed, strong] of literalReports(line, name, expected, bare, ph)) {
      if (strong) {
        if (!fixed) return false;
        found = true;
      } else if (weak >= 0) weak = fixed ? 1 : -1;
    }
    // Vitest puts the name second. A conditional before it is not a literal.
    for (const args of line.split(/\bannotate\s*\(/u).slice(1)) {
      if (!secondName.test(args)) continue;
      if (!annotation.test(args)) return false;
      found = true;
    }
  }
  return found || (!solo && weak > 0);
}

/** The internal release rule never trusts the candidate's paths, working tree or scripts. */
export async function versionChange(target: GitRepository, base: string, head: string) {
  return (await versionDiff((args) => gitText(target, args), base, head)) !== null;
}

/** The answer of a subcommand that must succeed. */
export async function gitText(
  target: GitRepository,
  args: readonly string[],
  input?: Uint8Array,
  index?: string,
) {
  return requiredText(await runGit(target, args, input, index));
}

// A byte-order mark is kept, never dropped: bytes and text must stay the same record.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export function decodeText(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new VerifyRefusal('git_failed');
  }
}

export const objectIdPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** The old value that lets `update-ref` only create a ref: zeros in the length of the repository's IDs. */
export const absentRef = (commit: string): string => '0'.repeat(commit.length);

/** The commit a revision names, or `null` when it names none. */
export async function resolveCommit(
  target: GitRepository,
  revision: string,
): Promise<string | null> {
  const answer = await askObjects(
    target,
    [revision],
    ['rev-parse', '--verify', '--quiet', '--end-of-options', revision + '^{commit}'],
  );
  if (answer.code !== 0) return null;
  const commit = decodeText(answer.stdout).trim();
  if (!objectIdPattern.test(commit)) throw new VerifyRefusal('git_failed');
  return commit;
}

export async function treeOf(target: GitRepository, commit: string): Promise<string> {
  const args = ['rev-parse', '--verify', '--end-of-options', commit + '^{tree}'];
  const tree = requiredText(await askObjects(target, [commit], args)).trim();
  if (!objectIdPattern.test(tree)) throw new VerifyRefusal('git_failed');
  return tree;
}

export function verifyGitObjectHash(oid: string, type: 'commit' | 'tree', bytes: Buffer): boolean {
  const algorithm = oid.length === 64 ? 'sha256' : 'sha1';
  const actual = createHash(algorithm)
    .update(`${type} ${bytes.length}\0`, 'utf8')
    .update(bytes)
    .digest('hex');
  return actual === oid;
}

/** A commit and the tree that its content names. */
export interface CommitAndTree {
  readonly commit: string;
  readonly tree: string;
}

/**
 * The commits that `HEAD` and full IDs name at one moment, by one Git start; `null` for any other
 * name and for one that is no commit. Each tree comes from the content of the very commit found, so a
 * branch that moves meanwhile never mixes two commits, and the content has to hash to the commit's ID.
 * The tree of a commit named by its ID has to be there as well. For `HEAD` it is not asked for: a
 * verification that goes on lists it next.
 */
export async function commitsAt(
  target: GitRepository,
  revisions: readonly string[],
): Promise<readonly (CommitAndTree | null)[]> {
  const isAsked = (revision: string) => revision === 'HEAD' || objectIdPattern.test(revision);
  const names = revisions
    .filter(isAsked)
    .flatMap((name) => [`${name}^{commit}`, ...(name === 'HEAD' ? [] : [`${name}^{tree}`])]);
  if (names.length === 0) return revisions.map(() => null);
  const answer = await runGit(
    target,
    ['cat-file', '--batch'],
    Buffer.from(names.join('\n') + '\n', 'utf8'),
  );
  // Without a single answer Git could not open the repository, which then has no such commit.
  if (answer.code !== 0 && answer.stdout.length === 0) return revisions.map(() => null);
  if (answer.code !== 0) throw new VerifyRefusal('git_failed');
  let start = 0;
  const found = revisions.map((revision) => {
    if (!isAsked(revision)) return null;
    const entry = batchEntry(answer.stdout, start);
    const top = revision === 'HEAD' ? null : batchEntry(answer.stdout, entry.end);
    start = top?.end ?? entry.end;
    if (entry.header === `${revision}^{commit} missing`) return null;
    // Git writes the ID of a tree in lowercase and takes it in either case.
    const named = /^tree ([0-9a-f]+)\n/iu.exec(entry.bytes?.toString('latin1') ?? '')?.[1];
    const tree = named?.toLowerCase();
    if (
      entry.type !== 'commit' ||
      tree?.length !== entry.object.length ||
      !verifyGitObjectHash(entry.object, 'commit', entry.bytes)
    )
      throw new VerifyRefusal('git_failed');
    if (top === null) return { commit: entry.object, tree };
    // A tag leads to a commit of another ID.
    if (entry.object !== revision) return null;
    if (top.type !== 'tree' || top.object !== tree || !verifyGitObjectHash(tree, 'tree', top.bytes))
      throw new VerifyRefusal('git_failed');
    return { commit: entry.object, tree };
  });
  if (start !== answer.stdout.length) throw new VerifyRefusal('git_failed');
  return found;
}

/** A fetch can deepen a shallow history, so what lies between two commits is no lasting answer. */
const askHistory = (target: GitRepository, commits: readonly string[], args: readonly string[]) =>
  commits.every((commit) => objectIdPattern.test(commit))
    ? askRepository(target, args, decided)
    : runGit(target, args);

/** Whether `older` is an ancestor of (or equal to) `newer`. */
export async function isAncestor(target: GitRepository, older: string, newer: string) {
  const args = ['merge-base', '--is-ancestor', older, newer];
  const answer = await askHistory(target, [older, newer], args);
  if (answer.code === 0) return true;
  if (answer.code === 1) return false;
  throw new VerifyRefusal('git_failed');
}

/**
 * The merge base Git names for two commits (one best common ancestor), or `null` when they have
 * none. Any other answer refuses.
 */
export async function mergeBase(
  target: GitRepository,
  one: string,
  two: string,
): Promise<string | null> {
  const answer = await askHistory(target, [one, two], ['merge-base', one, two]);
  const text = decodeText(answer.stdout);
  if (answer.code === 1 && text === '') return null;
  const commit = text.replace(/\n$/u, '');
  if (answer.code !== 0 || !objectIdPattern.test(commit)) throw new VerifyRefusal('git_failed');
  return commit;
}

export interface TreeEntry {
  readonly mode: string;
  readonly object: string;
  readonly path: string;
}

/** Every entry of the commit's tree, folders before what they hold. */
async function treeEntries(target: GitRepository, commit: string): Promise<TreeEntry[]> {
  const args = ['ls-tree', '-r', '-t', '-z', '--full-tree', commit];
  const listing = requiredText(await askObjects(target, [commit], args));
  return listing
    .split('\0')
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const match = /^(\d{6}) [a-z]+ ([0-9a-f]{40}|[0-9a-f]{64})\t(.+)$/su.exec(entry);
      if (!match) throw new VerifyRefusal('git_failed');
      return { mode: match[1]!, object: match[2]!, path: match[3]! };
    });
}

// Windows records no executable bit; elsewhere the bit must say what the mode says.
const recordsExecutableBit = process.platform !== 'win32';

// Only these read-only queries see the host configuration. Never carry it over to a
// conversion, even when a named filter is present in the commit.
function hostConfig(target: GitRepository, args: readonly string[]): Promise<GitAnswer> {
  const env = gitEnvironment();
  for (const key of ['GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL']) {
    if (process.env[key] === undefined) delete env[key];
    else env[key] = process.env[key];
  }
  return executeGit(target, args, env);
}

async function lineSettings(target: GitRepository) {
  const answer = await hostConfig(target, [
    'config',
    '-z',
    '--get-regexp',
    '^core\\.(autocrlf|eol)$',
  ]);
  if (answer.code === 1 && answer.stdout.length === 0) return [];
  if (answer.code !== 0) throw new VerifyRefusal('git_failed');
  const settings = new Map<string, string>();
  for (const row of decodeText(answer.stdout).split('\0')) {
    if (!row) continue;
    const [key, value = 'true', ...extra] = row.split('\n');
    if ((key !== 'core.autocrlf' && key !== 'core.eol') || extra.length)
      throw new VerifyRefusal('git_failed');
    settings.set(key, value);
  }
  // Repeated keys follow Git's own order, including per-worktree configuration.
  return Array.from(settings, ([key, value]) => ['-c', key + '=' + value]).flat();
}

/** Effective `core.symlinks` boolean from host + repository Git config, or `null` when unset/invalid. */
async function effectiveSymlinks(target: GitRepository): Promise<'true' | 'false' | null> {
  const answer = await hostConfig(target, ['config', '--type=bool', '--get', 'core.symlinks']);
  if (answer.code === 1 && answer.stdout.length === 0) return null;
  // An invalid boolean (exit 128) is not `false`; treat link stubs as dirty rather than crashing.
  if (answer.code === 128) return null;
  if (answer.code !== 0) throw new VerifyRefusal('git_failed');
  const value = decodeText(answer.stdout).trim();
  return value === 'true' || value === 'false' ? value : null;
}

/**
 * Git `-c core.symlinks=<value>` option matching what `isWorkingTreeClean` reads for `target`. Ask for
 * the checkout itself: the user's configuration can hold for one folder and not for another.
 */
export async function symlinkSetting(target: GitRepository): Promise<readonly string[]> {
  const value = await effectiveSymlinks(target);
  return value === null ? [] : ['-c', `core.symlinks=${value}`];
}

/** Whether effective Git configuration explicitly disables symbolic links (`core.symlinks=false`). */
async function symlinksDisabled(target: GitRepository): Promise<boolean> {
  return (await effectiveSymlinks(target)) === 'false';
}

export const TREE_WALK_CONCURRENCY = 32;

/** Runs `work` over `items` with at most `limit` in flight, draining cleanly on error. */
export async function runBounded<T>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<void>,
  stop: () => boolean = () => false,
): Promise<void> {
  const workers = Math.min(Math.max(1, limit), items.length);
  let next = 0;
  let failure: unknown = null;
  let failed = false;
  const run = async () => {
    while (!failed && !stop()) {
      const index = next++;
      if (index >= items.length) return;
      try {
        await work(items[index]!, index);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, () => run()));
  if (failed) throw failure;
}

async function convertedFiles(target: GitRepository, commit: string, files: readonly TreeEntry[]) {
  const settings = await lineSettings(target);
  const blobs = await blobContents(
    target,
    files.map((file) => file.object),
  );
  const objects = join(await commonDirectory(target), 'objects');
  return checkoutDifference(target, commit, objects, files, blobs, async (scratch, args, input) => {
    const env = { ...gitEnvironment(), GIT_ATTR_NOSYSTEM: '1' };
    const options = [
      '-c',
      'core.attributesFile=' + join(scratch.repository, '.git', 'info', 'no-attributes'),
      ...settings,
    ];
    const answer = await executeGit(scratch, [...options, ...args], env, input);
    if (answer.code !== 0) throw new VerifyRefusal('git_failed');
    return decodeText(answer.stdout);
  });
}

/**
 * On Windows, Git stores symbolic links with POSIX slashes in the tree blob but creates NTFS
 * symlinks with backslashes, so `readlink` returns backslashes for a clean checkout. Accept
 * backslash-to-slash equivalence only on `win32` for plain relative UTF-8 targets (no `/`, no
 * NUL, no leading `\`, no drive prefix), after exact raw bytes did not match.
 */
export function matchesWindowsSymlinkTarget(
  bytes: Buffer,
  entryObject: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false;
  if (bytes.length === 0 || !bytes.includes(0x5c) || !isUtf8(bytes)) return false;
  if (bytes.includes(0x2f) || bytes.includes(0x00) || bytes[0] === 0x5c) return false;
  if (
    bytes.length >= 2 &&
    bytes[1] === 0x3a &&
    ((bytes[0]! >= 0x41 && bytes[0]! <= 0x5a) || (bytes[0]! >= 0x61 && bytes[0]! <= 0x7a))
  )
    return false;
  const normalized = Buffer.from(bytes);
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i] === 0x5c) normalized[i] = 0x2f;
  }
  return gitBlobDigest(normalized, entryObject.length) === entryObject;
}

// Check raw bytes first. Only regular files with a mismatch are candidates for Git's
// built-in check-in conversion. Links, modes and names always have to match exactly; with
// `core.symlinks=false`, Git writes a `120000` link as a plain text file whose raw bytes equal
// the link target blob.
async function treeDifference(
  target: GitRepository,
  commit: string,
  entries: readonly TreeEntry[],
  forbidGit = false,
): Promise<TreeDifference> {
  let difference: TreeDifference = null;
  let dirty = false;
  // A path with a dot segment names another file here than in Git. One with a line feed or a carriage
  // return cannot be told to every command of Git, so it is refused as well.
  for (const entry of entries) {
    if (
      /[\n\r]/u.test(entry.path) ||
      entry.path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
    )
      return 'dirty_tree';
  }
  // Validate every tracked directory level by level from root downwards before any child is
  // inspected, so concurrent workers can never follow a symlinked parent outside the checkout.
  const dirsByDepth = new Map<number, TreeEntry[]>();
  const nonDirs: { readonly entry: TreeEntry; readonly index: number }[] = [];
  let maxDepth = -1;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry.mode === '040000') {
      const depth = entry.path.split('/').length - 1;
      maxDepth = Math.max(maxDepth, depth);
      const level = dirsByDepth.get(depth);
      if (level) level.push(entry);
      else dirsByDepth.set(depth, [entry]);
    } else {
      nonDirs.push({ entry, index });
    }
  }
  for (let depth = 0; depth <= maxDepth; depth++) {
    const level = dirsByDepth.get(depth);
    if (!level) continue;
    await runBounded(
      level,
      TREE_WALK_CONCURRENCY,
      async (entry) => {
        const path = join(target.repository, ...entry.path.split('/'));
        try {
          if (!(await retryWindowsBusy(() => lstat(path))).isDirectory()) dirty = true;
        } catch {
          dirty = true;
        }
      },
      () => dirty,
    );
    if (dirty) return 'dirty_tree';
  }
  // Asked once, and only when a link lies as a plain file.
  let disabled: Promise<boolean> | undefined;
  const allowsTextLinks = () => (disabled ??= symlinksDisabled(target));
  const fileSlots: (TreeEntry | undefined)[] = new Array(entries.length);
  await runBounded(
    nonDirs,
    TREE_WALK_CONCURRENCY,
    async ({ entry, index }) => {
      const path = join(target.repository, ...entry.path.split('/'));
      let status: Stats;
      try {
        status = await retryWindowsBusy(() => lstat(path));
      } catch {
        dirty = true;
        return;
      }
      if (entry.mode === '160000') {
        if (!status.isDirectory() || !(await isInPlace(target, entry.path))) dirty = true;
      } else if (entry.mode === '120000') {
        if (status.isSymbolicLink()) {
          const bytes = await readlink(path, { encoding: 'buffer' });
          if (
            gitBlobDigest(bytes, entry.object.length) !== entry.object &&
            !matchesWindowsSymlinkTarget(bytes, entry.object)
          )
            dirty = true;
        } else if (status.isFile() && (await allowsTextLinks())) {
          if (recordsExecutableBit && (status.mode & 0o111) !== 0) dirty = true;
          else {
            const bytes = await retryWindowsBusy(() => readFile(path)).catch(() => null);
            if (bytes === null || gitBlobDigest(bytes, entry.object.length) !== entry.object)
              dirty = true;
          }
        } else {
          dirty = true;
        }
      } else if (entry.mode === '100644' || entry.mode === '100755') {
        if (!status.isFile()) {
          dirty = true;
          return;
        }
        // Git calls a file executable by its owner bit; a plain file has no execute bit at all.
        const matchesMode =
          entry.mode === '100755' ? (status.mode & 0o100) !== 0 : (status.mode & 0o111) === 0;
        if (recordsExecutableBit && !matchesMode) {
          dirty = true;
          return;
        }
        fileSlots[index] = entry;
      } else {
        dirty = true;
      }
    },
    () => dirty,
  );
  if (dirty) return 'dirty_tree';
  const files = fileSlots.filter((entry): entry is TreeEntry => entry !== undefined);
  const hashed: (string | null)[] = new Array(files.length).fill(null);
  await runBounded(
    files,
    TREE_WALK_CONCURRENCY,
    async (file, index) => {
      const path = join(target.repository, ...file.path.split('/'));
      hashed[index] = await fileBlobDigest(path, file.object.length);
      if (hashed[index] === null) dirty = true;
    },
    () => dirty,
  );
  if (dirty) return 'dirty_tree';
  const changed = files.filter((file, index) => file.object !== hashed[index]);
  if (changed.length) difference = await convertedFiles(target, commit, changed);
  return (await checkDirectoryEntries(target, entries, forbidGit)) ? difference : 'dirty_tree';
}

/** Inspect the index, the tracked entries on disk and untracked names. A staged
 * change or untracked addition takes precedence over a line-ending diagnosis. */
export async function workingTreeDifference(
  target: GitRepository,
  commit: string,
): Promise<TreeDifference> {
  const index = commitIndex(target, commit);
  try {
    return await cleanDifference(index);
  } finally {
    await index.close();
  }
}

/**
 * What lies beside the commit's tree and makes a checkout unclean: each untracked file and folder
 * that the `.gitignore` files of the working tree do not ignore. A folder that holds nothing
 * tracked is one entry ending in `/`, as `CommitIndex.untrackedFiles` says.
 */
export async function untrackedAdditions(
  target: GitRepository,
  commit: string,
): Promise<readonly string[]> {
  const index = commitIndex(target, commit);
  try {
    return await index.untrackedFiles(true);
  } finally {
    await index.close();
  }
}

/** Never trust the index's stat data, assume-unchanged or skip-worktree bits. */
export async function isWorkingTreeClean(target: GitRepository, commit: string) {
  return (await workingTreeDifference(target, commit)) === null;
}

/**
 * Whether a folder of the checkout lies where its name says and not behind a junction. The path that
 * the system names decides, letter by letter: a junction that names its target by volume has the
 * device and the file number of that target, so on Windows these two tell nothing.
 */
async function isInPlace(target: GitRepository, path: string): Promise<boolean> {
  const parts = path.split('/');
  const named = join(target.repository, ...parts);
  try {
    const [top, real] = await Promise.all([realpath(target.repository), realpath(named)]);
    const place = join(top, ...parts);
    if (real === place) return true;
    // macOS alone opens one folder by both Unicode forms of its name, and answers with the one it keeps.
    if (process.platform !== 'darwin' || real.normalize('NFC') !== place.normalize('NFC'))
      return false;
    const [own, found] = await Promise.all([lstat(named), lstat(real)]);
    return own.dev === found.dev && own.ino === found.ino;
  } catch {
    return false;
  }
}

/**
 * A lookup can resolve an ignored case variant. Require every tracked spelling in its parent's
 * listing, and still refuse special entries (sockets, devices and FIFOs) in tracked folders.
 */
async function checkDirectoryEntries(
  target: GitRepository,
  entries: readonly TreeEntry[],
  forbidGit = false,
) {
  const missing = new Set(entries.map((entry) => entry.path));
  const folders = [
    '',
    ...entries.filter((entry) => entry.mode === '040000').map((entry) => entry.path),
  ];
  const tracked = new Set(folders);
  let ok = true;
  await runBounded(
    folders,
    TREE_WALK_CONCURRENCY,
    async (folder) => {
      const listing = await readdir(join(target.repository, ...folder.split('/').filter(Boolean)), {
        withFileTypes: true,
        encoding: 'buffer',
      });
      for (const entry of listing) {
        // Git paths were decoded strictly. Invalid bytes must never match a replacement character.
        const name = isUtf8(entry.name) ? entry.name.toString('utf8') : null;
        if (name !== null && openedName(name) === '.git') {
          if (!forbidGit && folder === '' && name === '.git') continue;
          ok = false;
          return;
        }
        if (!entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink()) {
          ok = false;
          return;
        }
        if (name === null) continue;
        const path = folder === '' ? name : folder + '/' + name;
        // `lstat` takes a junction that names its target by volume for a folder, and the listing for
        // a link. So does it with a folder kept in the cloud, which lies where its name says.
        if (entry.isSymbolicLink() && tracked.has(path) && !(await isInPlace(target, path))) {
          ok = false;
          return;
        }
        missing.delete(path);
      }
    },
    () => !ok,
  );
  return ok && missing.size === 0;
}

/**
 * Whether the commit's tree is still on disk exactly, as `isWorkingTreeClean` checks it, without
 * the check for untracked files: the outputs and reports of verification's own steps are untracked
 * and may be there. Verification checks it right before and after each dispatch. The tree is listed
 * anew on every call, like the working tree: Git does not check that an object's bytes hash to its
 * name, so a list read earlier can differ from what the object files name now.
 */
export async function isTreeIntact(target: GitRepository, commit: string) {
  const index = commitIndex(target, commit);
  try {
    return (await index.difference()) === null;
  } finally {
    await index.close();
  }
}

/** Whether the checkout's own index holds the commit's tree, as Git compares the two. */
async function isStagedTree(target: GitRepository, commit: string): Promise<boolean> {
  const staged = await runGit(target, [
    'diff-index',
    '--cached',
    '--ignore-submodules=none',
    '--quiet',
    commit,
  ]);
  if (staged.code > 1) throw new VerifyRefusal('git_failed');
  return staged.code === 0;
}

// Refuse entries whose full path approaches Git's 4096-byte PATH_MAX: `ls-files` may omit paths
// beyond that length, so an unignored deep file must fail closed as dirty.
const MAXIMUM_IGNORED_PATH_BYTES = 3900;

// `git check-ignore -v` keeps one list for the top and one for each folder on the way down. The 25th
// moves them all, and Git then reads the rule's file from the old place: it crashes, or says anything.
const MAXIMUM_IGNORED_FOLDERS = 23;

// HFS+ passes over these characters in a name, so it opens `.git<U+200C>ignore` as `.gitignore`. The
// list is the one of Git itself (`next_hfs_char` in its `utf8.c`).
const passedOver = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;

/** A name of one file or folder as the file system that tells the fewest names apart opens it. */
export const openedName = (name: string): string =>
  name.replace(passedOver, '').normalize('NFC').toLowerCase();

const isIgnoreFile = (path: string) => path === '.gitignore' || path.endsWith('/.gitignore');

const isCaseFoldedIgnoreFile = (path: string) =>
  openedName(path.split('/').at(-1)!) === '.gitignore';

/**
 * On Windows, Git opens a committed `.GITIGNORE` when asked for `.gitignore` and prints
 * `.gitignore` as the rule source. Accept that case-folded source only when `lstat` proves both
 * paths resolve to the exact same unlinked regular file on disk.
 */
async function isCommittedIgnoreSource(
  repository: string,
  source: string,
  committed: ReadonlySet<string>,
  committedByLower: ReadonlyMap<string, string>,
  verified: Map<string, boolean>,
): Promise<boolean> {
  if (!isIgnoreFile(source)) return false;
  if (committed.has(source)) return true;
  if (process.platform !== 'win32') return false;
  const cached = verified.get(source);
  if (cached !== undefined) return cached;
  const tracked = committedByLower.get(source.toLowerCase());
  if (tracked === undefined) {
    verified.set(source, false);
    return false;
  }
  let same = false;
  try {
    const [a, b] = await Promise.all([
      lstat(join(repository, source), { bigint: true }),
      lstat(join(repository, tracked), { bigint: true }),
    ]);
    same =
      a.isFile() &&
      b.isFile() &&
      a.nlink === 1n &&
      b.nlink === 1n &&
      a.dev === b.dev &&
      a.ino !== 0n &&
      a.ino === b.ino;
  } catch {
    same = false;
  }
  verified.set(source, same);
  return same;
}

/**
 * Those of the paths that a rule of the commit ignores: one in a `.gitignore` file of `committed`, never
 * in the repository's or the user's own exclude files, nor a negated one (`!`). None on an error of Git.
 * `empty` becomes an empty repository to ask from: Git always reads the exclude file of the repository it
 * runs in, and a rule for a folder there would hide the one of the commit for its files.
 */
async function ignoredByCommit(
  target: GitRepository,
  empty: string,
  committed: ReadonlySet<string>,
  committedByLower: ReadonlyMap<string, string>,
  paths: readonly string[],
): Promise<ReadonlySet<string>> {
  for (const name of ['objects', 'refs']) await mkdir(join(empty, name), { recursive: true });
  await writeFile(join(empty, 'HEAD'), 'ref: refs/heads/none\n');
  const place = ['--git-dir', empty, '--work-tree', target.repository];
  // `git check-ignore` treats paths literally and refuses `GIT_LITERAL_PATHSPECS=1`.
  const env = gitEnvironment();
  delete env.GIT_LITERAL_PATHSPECS;
  const answer = await executeGit(
    target,
    [...place, 'check-ignore', '--no-index', '-v', '-z', '--stdin'],
    env,
    Buffer.from(paths.map((path) => './' + path).join('\0') + '\0', 'utf8'),
  );
  const ignored = new Set<string>();
  if (answer.code !== 0) return ignored;
  // Four fields for each path: the file of the rule, its line, the rule and the path. A rule need not
  // be UTF-8, and only its first character counts here, so the fields are taken apart as bytes.
  const fields = Buffer.from(answer.stdout).toString('latin1').split('\0');
  const text = (field: string) => decodeText(Buffer.from(field, 'latin1'));
  const verified = new Map<string, boolean>();
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const source = text(fields[index]!);
    if (
      !fields[index + 2]!.startsWith('!') &&
      (await isCommittedIgnoreSource(
        target.repository,
        source,
        committed,
        committedByLower,
        verified,
      ))
    )
      ignored.add(text(fields[index + 3]!).replace(/^\.\//u, ''));
  }
  return ignored;
}

/**
 * What a rule has to ignore in an untracked folder: every file and link in it, without following a link,
 * and the folder itself for one that nobody can read or with something that no rule for a file can cover.
 * That is an own `.gitignore` or `.git`, a special file, a path so long or so deep that Git cannot answer
 * for it, on Windows a name that ends in a dot, or a folder that lies somewhere else. None when it holds
 * nothing but folders, `null` when it holds too much. That Git lists nothing in a folder is no
 * proof: on Windows it walks through a junction and opens `x` for `x.`. So every one is looked into.
 */
async function contentsOf(target: GitRepository, entry: string): Promise<string[] | null> {
  const found: string[] = [];
  let budget = 100_000;
  // Whether a rule can answer for what is in the folder or for the folder itself.
  const walk = async (path: string): Promise<boolean> => {
    try {
      return await look(path);
    } catch (error) {
      if (budget < 0) throw error;
      // Nobody can look into it, so only a rule for the folder itself covers it.
      found.push(path);
      return true;
    }
  };
  const look = async (path: string): Promise<boolean> => {
    const whole = () => {
      found.push(path);
      return true;
    };
    const parts = path.split('/');
    if (parts.length > MAXIMUM_IGNORED_FOLDERS) return false;
    if (process.platform === 'win32' && path.endsWith('.')) return false;
    const folder = join(target.repository, ...parts);
    if (!(await isInPlace(target, path)) || !(await lstat(folder)).isDirectory()) return false;
    const entries = await readdir(folder, { withFileTypes: true, encoding: 'buffer' });
    for (const child of entries) {
      if ((budget -= 1) < 0) throw new Error('The folder holds too much');
      if (!isUtf8(child.name)) return whole();
      const name = child.name.toString('utf8');
      if (['.gitignore', '.git'].includes(openedName(name))) return whole();
      if (process.platform === 'win32' && name.endsWith('.')) return whole();
      if (Buffer.byteLength(join(folder, name), 'utf8') >= MAXIMUM_IGNORED_PATH_BYTES)
        return whole();
      // The listing takes a junction by volume and a folder kept in the cloud for a link, `lstat` for a
      // folder. Where it lies tells the two apart.
      const isFolder =
        child.isDirectory() ||
        (child.isSymbolicLink() && (await lstat(join(folder, name))).isDirectory());
      if (isFolder) {
        if (!(await walk(`${path}/${name}`))) return whole();
      } else if (child.isFile() || child.isSymbolicLink()) found.push(`${path}/${name}`);
      else return whole();
    }
    return true;
  };
  try {
    return (await walk(entry.replace(/\/$/u, ''))) ? found : null;
  } catch {
    return null;
  }
}

/**
 * The untracked listings of one moment of a check. Every listing reads the working tree anew against
 * exactly the commit's tree; the repository's own exclude files are not read. One start of `ls-files`
 * names the untracked files and the entries of the checkout's own index. When these are the commit's
 * tree to the byte, the listing is what one against a fresh index of the commit says, since nothing but
 * the index tells the two calls apart. Otherwise the listing is made again against such a fresh index,
 * which Git reads once from the commit's tree into a temporary folder.
 */
export interface CommitIndex {
  /**
   * The untracked files that the `.gitignore` files of the working tree do not ignore, each by its
   * path as Git names it. With `folders`, a folder that holds nothing tracked is one entry ending in
   * `/`, unless a rule of the commit ignores every file and link in it (e.g. `__pycache__/*.pyc` under
   * `*.py[cod]`) or the folders in it as a whole (`.husky/` under `.husky/_/`). So a folder without any
   * file is not listed either: no commit can hold one. One that nobody can look into, or that is deeper
   * than Git can answer for, stays an entry.
   */
  untrackedFiles(folders?: boolean): Promise<readonly string[]>;
  /**
   * Every untracked entry with no ignore rule applied: files by path, and a folder that holds
   * nothing tracked as one entry ending in `/` (so an ignored dependency folder is one entry).
   */
  untrackedEntries(): Promise<readonly string[]>;
  /** Whether a rule of the commit ignores every one of these untracked folders as a whole. */
  ignoresFolders(folders: readonly string[]): Promise<boolean>;
  /** Removes the temporary folder; a later listing refuses. */
  close(): Promise<void>;
}

// One checkout can have multiple Git indexes. Keep each ignore decision local to
// the owning commit, then name the entries relative to the top checkout.
export interface CheckoutIndex extends CommitIndex {
  /**
   * How the checkout's own index and the files of the commit on the disk differ from the commit. The
   * untracked names that came with this answer serve the next `untrackedFiles(true)`, once.
   */
  difference(): Promise<TreeDifference>;
  /** The entries of the commit's tree that this index compares with the disk. */
  trackedEntries(): Promise<readonly TrackedEntry[]>;
}

/** `listed` is the commit's tree where the same check has just listed it. */
export function commitIndex(
  target: GitRepository,
  commit: string,
  listed?: TreeEntry[],
): CheckoutIndex {
  // The top checkout first, then its submodules.
  const parts: { readonly prefix: string; readonly index: LocalIndex }[] = [];
  let closed = false;
  const scan = async () => {
    const tree = listed ?? (await treeEntries(target, commit));
    parts.push({ prefix: '', index: localIndex(target, commit, tree) });
    const { issue } = await compareModules(target, commit, tree, undefined, {
      include(index, name) {
        parts.push({ prefix: name + '/', index });
      },
    });
    return { tree, issue };
  };
  let pending: ReturnType<typeof scan> | undefined;
  const inspect = () => {
    if (closed) throw new Error('The commit index is closed');
    return (pending ??= scan());
  };
  const list = async (read: (index: CommitIndex) => Promise<readonly string[]>) => {
    if ((await inspect()).issue) throw new VerifyRefusal('tree_entry_refused');
    const paths: string[] = [];
    for (const { prefix, index } of parts)
      for (const path of await read(index)) paths.push(prefix + path);
    return parts.length === 1 ? paths : paths.sort();
  };
  return {
    async difference() {
      const { issue } = await inspect();
      return issue ? 'dirty_tree' : parts[0]!.index.difference();
    },
    trackedEntries: async () => (await inspect()).tree,
    untrackedFiles: (folders) => list((index) => index.untrackedFiles(folders)),
    untrackedEntries: () => list((index) => index.untrackedEntries()),
    async ignoresFolders(folders) {
      if (folders.length === 0) return true;
      if ((await inspect()).issue) return false;
      const grouped = new Map<CommitIndex, string[]>();
      for (const folder of folders) {
        const clean = folder.replace(/\/$/u, '');
        let owner = parts[0]!;
        for (const part of parts) {
          if (part.prefix === '') continue;
          // An ignore file at a submodule root is never hidden by an ignored folder.
          if (clean + '/' === part.prefix) return false;
          if (clean.startsWith(part.prefix) && part.prefix.length > owner.prefix.length)
            owner = part;
        }
        const rel = clean.slice(owner.prefix.length);
        const bucket = grouped.get(owner.index) ?? [];
        bucket.push(rel);
        grouped.set(owner.index, bucket);
      }
      for (const [index, bucket] of grouped)
        if (!(await index.ignoresFolders(bucket))) return false;
      return true;
    },
    async close() {
      closed = true;
      await Promise.all(parts.map(({ index }) => index.close()));
    },
  };
}

async function cleanDifference(index: CheckoutIndex): Promise<TreeDifference> {
  const difference = await index.difference();
  if (difference === 'dirty_tree') return difference;
  return (await index.untrackedFiles(true)).length === 0 ? difference : 'dirty_tree';
}

/** The raw inputs of a clean checkout and its tracked entries, from the very indexes used to check it. */
export async function cleanEntries(target: GitRepository, commit: string) {
  const index = commitIndex(target, commit);
  try {
    if ((await cleanDifference(index)) !== null) return null;
    return { untracked: await index.untrackedEntries(), tracked: await index.trackedEntries() };
  } finally {
    await index.close();
  }
}

/** The submodules and then the whole checkout, both against one listing of the commit's tree. */
export async function compareCheckout(target: GitRepository, head: string, base: string) {
  const tree = await treeEntries(target, head);
  const { issue } = await compareModules(target, head, tree, base);
  if (issue) return { issue, difference: null };
  const index = commitIndex(target, head, tree);
  try {
    return { issue, difference: await cleanDifference(index) };
  } finally {
    await index.close();
  }
}

interface LocalIndex extends CommitIndex {
  /** The part of `CheckoutIndex.difference` that this one checkout answers, without its submodules. */
  difference(forbidGit?: boolean): Promise<TreeDifference>;
}

const splitNames = (names: Buffer) =>
  decodeText(names)
    .split('\0')
    .filter((path) => path.length > 0);

const unignored = '--exclude-per-directory=.gitignore';

/** The index of one checkout; `entries` is the tree of `commit` as Git has just listed it. */
function localIndex(
  target: GitRepository,
  commit: string,
  entries: readonly TreeEntry[],
): LocalIndex {
  let folder: string | null = null;
  let fresh: Promise<string> | null = null;
  let staged: Buffer | null = null;
  // Kept undecoded: a name that is not UTF-8 refuses the listing, not the comparison before it.
  let answered: Buffer | null = null;
  let closed = false;
  const ownFolder = () => {
    if (closed) throw new Error('The commit index is closed');
    return (folder ??= disposableFolder('temrax-verify-index'));
  };
  const freshIndex = () =>
    (fresh ??= (async () => {
      const file = join(ownFolder(), 'index');
      await gitText(target, ['read-tree', commit], undefined, file);
      return file;
    })());
  // `null` unless this very answer shows that the checkout's own index holds the commit's tree.
  const listBeside = async (options: readonly string[]): Promise<Buffer | null> => {
    if (closed) throw new Error('The commit index is closed');
    const bytes = await indexBytes(target.repository, moduleStores.get(target));
    if (bytes === null || !isPlainIndex(bytes, commit.length / 2)) return null;
    const answer = await runGit(target, [
      'ls-files',
      '--stage',
      '--others',
      '-t',
      ...options,
      '-z',
    ]);
    if (answer.code !== 0) return null;
    return untrackedBeside(answer.stdout, (staged ??= stagedTree(entries)));
  };
  const others = async (options: readonly string[]) => {
    // Once a listing needed the fresh index, the others of this moment use it as well.
    const names = fresh === null ? await listBeside(options) : null;
    if (names !== null) return splitNames(names);
    const index = await freshIndex();
    const args = ['ls-files', '--others', ...options, '-z'];
    return (await gitText(target, args, undefined, index)).split('\0').filter(Boolean);
  };
  const ignoredPaths = async (paths: readonly string[]): Promise<ReadonlySet<string>> => {
    if (paths.length === 0) return new Set();
    const files = entries.filter(({ mode }) => mode !== '040000').map(({ path }) => path);
    const committed = new Set(files.filter(isIgnoreFile));
    const committedByLower = new Map<string, string>();
    if (process.platform === 'win32') {
      for (const file of files) {
        if (!isIgnoreFile(file) && isCaseFoldedIgnoreFile(file))
          committedByLower.set(file.toLowerCase(), file);
      }
    }
    return ignoredByCommit(target, join(ownFolder(), 'empty'), committed, committedByLower, paths);
  };
  let knownUnignoredFiles: readonly string[] = [];
  return {
    async difference(forbidGit = false) {
      const onDisk = await treeDifference(target, commit, entries, forbidGit);
      if (onDisk === 'dirty_tree') return onDisk;
      // Git is asked last: a file that another program makes or removes meanwhile is seen as it is now.
      answered = await listBeside(['--directory', unignored]);
      return answered === null && !(await isStagedTree(target, commit)) ? 'dirty_tree' : onDisk;
    },
    untrackedFiles: async (folders = false) => {
      const known = folders ? answered : null;
      if (folders) answered = null;
      const raw =
        known === null
          ? await others([...(folders ? ['--directory'] : []), unignored])
          : splitNames(known);
      if (!folders) {
        knownUnignoredFiles = raw;
        return raw;
      }
      const candidates = raw.filter(
        (entry) =>
          entry.endsWith('/') && !knownUnignoredFiles.some((file) => file.startsWith(entry)),
      );
      if (candidates.length === 0) return raw;
      const nonEmpty = new Set(await others(['--directory', '--no-empty-directory', unignored]));
      const contents = new Map<string, readonly string[]>();
      for (const entry of candidates) {
        const own = nonEmpty.has(entry) ? null : await contentsOf(target, entry);
        if (own !== null) contents.set(entry, own);
      }
      if (contents.size === 0) return raw;
      const paths = [...contents.values()].flat();
      const ignored = await ignoredPaths(paths);
      return raw.filter((entry) => !contents.get(entry)?.every((path) => ignored.has(path)));
    },
    untrackedEntries: () => others(['--directory']),
    async ignoresFolders(folders) {
      if (folders.some((path) => path.split('/').length > MAXIMUM_IGNORED_FOLDERS)) return false;
      const ignored = await ignoredPaths(folders);
      return folders.every((path) => ignored.has(path));
    },
    async close() {
      closed = true;
      // Git may still be writing there.
      await fresh?.catch(() => null);
      if (folder !== null) await rm(folder, { recursive: true, force: true });
    },
  };
}

/** Every untracked entry of the working tree with no ignore rule applied, as `CommitIndex` lists it. */
export async function untrackedEntries(
  target: GitRepository,
  commit: string,
): Promise<readonly string[]> {
  const index = commitIndex(target, commit);
  try {
    return await index.untrackedEntries();
  } finally {
    await index.close();
  }
}

/** Every file, link and folder of the commit's tree with its mode and object, as Git lists it. */
export async function trackedEntries(
  target: GitRepository,
  commit: string,
): Promise<readonly TrackedEntry[]> {
  return treeEntries(target, commit);
}
export type TrackedEntry = TreeEntry;

/** A gitlink reserves the entire child checkout, including ignored output paths. */
export function containingSubmodule(
  entries: readonly TrackedEntry[],
  path: string,
): string | undefined {
  const key = openedName(path);
  return entries.find((entry) => {
    if (entry.mode !== '160000') return false;
    const link = openedName(entry.path);
    return key === link || key.startsWith(link + '/');
  })?.path;
}

export interface SubmodulePin {
  readonly path: string;
  readonly commit: string;
}

type ModuleIssue = { submodules: string[]; hint: string };
type ModuleCheck = { pins: SubmodulePin[]; issue: ModuleIssue | null };
type ModuleCopy = { output?: string; copy?: string | undefined; readOnly?: boolean };
type ModuleWalk = ModuleCopy & { include?: (index: LocalIndex, name: string) => void };

const unsafePart = /^(?:\.|\.\.|\.git|)$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)|[\x00-\x1f]/iu;

// Check each existing component before creating or entering its child.
async function moduleDirectory(root: string, path: string, create = false) {
  let current = await realpath(root);
  for (const part of path.split('/')) {
    current = join(current, part);
    if (create)
      await mkdir(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    if (!(await lstat(current)).isDirectory() || (await realpath(current)) !== current)
      return false;
  }
  return true;
}
function portable(path: string): boolean {
  return path
    .split('/')
    .every((part) => !unsafePart.test(openedName(part)) && !/[\\:*?"<>|\r\n]|[. ]$/u.test(part));
}

// Object buckets, packs and metadata must stay in the initialized store.
// Returns a deterministic metadata digest of every regular file in the object store,
// or null if any entry is a symlink, junction, or non-regular file.
async function objectStoreStamp(folder: string): Promise<string | null> {
  const lines: string[] = [];
  let ok = true;
  async function collect(dir: string, prefix: string): Promise<void> {
    if (!ok) return;
    const items = await readdir(dir, { withFileTypes: true });
    await runBounded(
      items,
      TREE_WALK_CONCURRENCY,
      async (item) => {
        const full = join(dir, item.name);
        const rel = prefix ? `${prefix}/${item.name}` : item.name;
        if (item.isFile()) {
          const status = await lstat(full, { bigint: true });
          if (!status.isFile()) {
            ok = false;
            return;
          }
          lines.push(
            `f\0${rel}\0${status.size}\0${status.mtimeNs}\0${status.ctimeNs}\0${status.ino}\0${status.dev}\0${status.mode}\n`,
          );
          return;
        }
        if (!item.isDirectory() || !(await lstat(full)).isDirectory()) {
          ok = false;
          return;
        }
        lines.push(`d\0${rel}\n`);
        await collect(full, rel);
      },
      () => !ok,
    );
  }
  await collect(folder, '');
  if (!ok) return null;
  lines.sort();
  const hash = createHash('sha256');
  for (const line of lines) hash.update(line);
  return hash.digest('hex');
}

function treeEntriesDigest(entries: readonly TreeEntry[]): string {
  const hash = createHash('sha256');
  for (const entry of entries) hash.update(`${entry.mode}\0${entry.object}\0${entry.path}\n`);
  return hash.digest('hex');
}

interface ModuleStoreInfo {
  readonly store: string;
  readonly objectsStamp: string;
}

// Git chooses a module name independently of its path. Read the initialized
// checkout's gitfile, never a location or a command from .gitmodules.
async function moduleStore(
  folder: string,
  adminDir: () => Promise<string>,
): Promise<ModuleStoreInfo | '' | null> {
  const file = join(folder, '.git');
  const status = await lstat(file).catch(() => null);
  if (!status) return null;
  if (!status.isFile() || status.size > 8192) return '';
  const match = /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(decodeText(await readFile(file)));
  if (!match) return '';
  const admin = await adminDir();
  const store = resolve(folder, match[1]!);
  const name = relative(join(admin, 'modules'), store);
  if (
    isAbsolute(name) ||
    !portable(name.split(sep).join('/')) ||
    !(await moduleDirectory(admin, 'modules/' + name.split(sep).join('/')))
  )
    return '';
  if (!(await moduleDirectory(store, 'objects')) || !(await moduleDirectory(store, 'refs')))
    return '';
  const objectsStamp = await objectStoreStamp(join(store, 'objects'));
  if (!objectsStamp) return '';
  for (const file of ['config', 'HEAD', 'index'])
    if (!(await lstat(join(store, file))).isFile()) return '';
  for (const item of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates'])
    if (await lstat(join(store, item)).catch(() => null)) return '';
  return { store, objectsStamp };
}

const initAction =
  'After checking the module sources, run "git submodule update --init --recursive --checkout" outside verification.';
const linksOf = (entries: readonly TreeEntry[]) => entries.filter((e) => e.mode === '160000');
const MAX_MODULE_BATCH_BYTES = 64 * 1024 * 1024;
const MAX_RETAINED_OUTPUT_BYTES = 16 * 1024 * 1024;

interface RetainedOutputBudget {
  remaining: number;
}

async function writeModuleFiles(
  child: GitRepository,
  entries: readonly TreeEntry[],
  output: string,
  blobs: ReadonlyMap<string, Buffer>,
): Promise<string | null> {
  let disabled: Promise<boolean> | undefined;
  const allowsSymlinks = async () => !(await (disabled ??= symlinksDisabled(child)));
  for (const file of entries) {
    if (file.mode === '040000' || file.mode === '160000') continue;
    const data = blobs.get(file.object);
    if (!data) return initAction;
    const place = join(output, file.path);
    const prefix = file.path.slice(0, file.path.lastIndexOf('/') + 1);
    if (prefix && !(await moduleDirectory(output, prefix.slice(0, -1), true)))
      return 'Use a normal directory.';
    if (file.mode === '120000' && (await allowsSymlinks())) await symlink(decodeText(data), place);
    else await writeFile(place, data, { flag: 'wx', mode: file.mode === '100755' ? 0o755 : 0o644 });
  }
  return null;
}

async function moduleFiles(
  child: GitRepository,
  entries: TreeEntry[],
  output?: string,
  retain?: RetainedOutputBudget,
): Promise<{ readonly issue: string | null; readonly retained?: ReadonlyMap<string, Buffer> }> {
  const files = entries.filter((e) => e.mode !== '040000' && e.mode !== '160000');
  if (!files.length) return { issue: null, ...(retain ? { retained: new Map() } : {}) };
  const byObject = new Map<string, TreeEntry[]>();
  const unique: string[] = [];
  for (const file of files) {
    const bucket = byObject.get(file.object);
    if (bucket) bucket.push(file);
    else {
      byObject.set(file.object, [file]);
      unique.push(file.object);
    }
  }
  // Size batches by wire bytes before reading so small and large file counts use one batch while
  // large media files stay within Git's output buffer.
  const sizes = (
    await gitText(
      child,
      ['cat-file', '--batch-check=%(objectsize)'],
      Buffer.from(unique.join('\n') + '\n'),
    )
  )
    .trimEnd()
    .split('\n');
  if (sizes.length !== unique.length) return { issue: initAction };
  let totalBytes = 0;
  for (let i = 0; i < unique.length; i++) {
    const raw = sizes[i] ?? '';
    if (!/^(?:0|[1-9][0-9]*)$/u.test(raw)) return { issue: initAction };
    const size = Number(raw);
    if (!Number.isSafeInteger(size)) return { issue: initAction };
    totalBytes += size;
  }
  const keepRetained = retain !== undefined && totalBytes <= retain.remaining;
  const retained = keepRetained ? new Map<string, Buffer>() : undefined;
  if (keepRetained) retain.remaining -= totalBytes;
  let disabled: Promise<boolean> | undefined;
  const allowsSymlinks = async () => !(await (disabled ??= symlinksDisabled(child)));
  for (let i = 0; i < unique.length;) {
    let bytes = 0;
    const start = i;
    while (i < unique.length) {
      const size = Number(sizes[i]);
      const entryBytes = size + 128;
      if (i > start && bytes + entryBytes > MAX_MODULE_BATCH_BYTES) break;
      bytes += entryBytes;
      i++;
    }
    const group = unique.slice(start, i);
    const contents = await blobContents(child, group);
    for (const object of group) {
      const data = contents.get(object);
      if (!data || gitBlobDigest(data, object.length) !== object) return { issue: initAction };
      if (data.subarray(0, 64).toString().startsWith('version https://git-lfs.github.com/spec/v1'))
        return { issue: 'Use a revision without Git LFS content in the submodule.' };
      if (retained) retained.set(object, data);
      for (const file of byObject.get(object)!) {
        if (file.mode === '120000') {
          const link = decodeText(data);
          if (!portable(link)) return { issue: 'Use links that stay in the submodule.' };
        } else if (file.mode !== '100644' && file.mode !== '100755')
          return { issue: 'Use ordinary files in the submodule.' };
        if (!output) continue;
        const place = join(output, file.path);
        const prefix = file.path.slice(0, file.path.lastIndexOf('/') + 1);
        if (prefix && !(await moduleDirectory(output, prefix.slice(0, -1), true)))
          return { issue: 'Use a normal directory.' };
        if (file.mode === '120000' && (await allowsSymlinks()))
          await symlink(decodeText(data), place);
        else
          await writeFile(place, data, {
            flag: 'wx',
            mode: file.mode === '100755' ? 0o755 : 0o644,
          });
      }
    }
  }
  return { issue: null, ...(retained ? { retained } : {}) };
}

/** Compare all initialized children before preparing any private copy.
 * The root gitlink already binds the whole nested tree. Re-read it at each check. */
export async function checkSubmodules(
  target: GitRepository,
  head: string,
  base?: string,
  options: ModuleCopy = {},
): Promise<ModuleCheck> {
  return compareModules(target, head, await treeEntries(target, head), base, options);
}

async function compareModules(
  target: GitRepository,
  head: string,
  tree: TreeEntry[],
  base?: string,
  {
    output,
    copy: copyRoot = target.moduleSource ? target.repository : undefined,
    readOnly,
    include,
  }: ModuleWalk = {},
): Promise<ModuleCheck> {
  const pins: SubmodulePin[] = [];
  const copies: {
    child: GitRepository;
    path: string;
    entries: TreeEntry[];
    retained?: ReadonlyMap<string, Buffer>;
  }[] = [];
  const links = linksOf(tree);
  if (!links.length) return { pins, issue: null };
  if (base && head !== base) {
    const before = new Map(linksOf(await treeEntries(target, base)).map((e) => [e.path, e.object]));
    const changed = links
      .filter((e) => before.get(e.path) !== e.object)
      .map((e) => e.path)
      .sort();
    if (changed.length)
      return {
        pins,
        issue: {
          submodules: changed,
          hint: `Keep submodule commits unchanged for this delivery at ${changed.map((x) => JSON.stringify(x)).join(', ')}.`,
        },
      };
  }
  let verified = verifiedModuleBlobs.get(target);
  if (!verified) {
    verified = new Map();
    verifiedModuleBlobs.set(target, verified);
  }
  const outputBudget: RetainedOutputBudget | undefined = output
    ? { remaining: MAX_RETAINED_OUTPUT_BYTES }
    : undefined;
  async function walk(
    parent: GitRepository,
    items: TreeEntry[],
    prefix: string,
    depth: number,
  ): Promise<ModuleIssue | null> {
    let parentAdmin: Promise<string> | undefined;
    const adminDir = () =>
      (parentAdmin ??= gitText(parent, ['rev-parse', '--absolute-git-dir']).then((value) =>
        realpath(value.trimEnd()),
      ));
    for (const { path, object } of items) {
      const name = prefix + path;
      const fail = (hint: string) => ({
        submodules: [name],
        hint: `Submodule ${JSON.stringify(name)} at ${object}. ${hint}`,
      });
      if (depth > 8 || pins.length >= 128)
        return fail('Reduce the project to at most 8 levels and 128 submodules.');
      const unsafe = 'Keep the module and its Git store within their owning directories.';
      if (!portable(path)) return fail(unsafe);
      const repository = join(parent.repository, path);
      const child = { repository, git: target.git };
      try {
        const uninitialized = 'Not initialized. ' + initAction;
        if (!(await lstat(repository).catch(() => null))) return fail(uninitialized);
        if (!(await moduleDirectory(parent.repository, path))) return fail(unsafe);
        const storeInfo = await moduleStore(repository, adminDir);
        if (storeInfo === null) return fail(uninitialized);
        if (!storeInfo) return fail(unsafe);
        const { store, objectsStamp } = storeInfo;
        moduleStores.set(child, store);
        const keys = await untrustedConfigurationKeys(child);
        if (keys.length) return fail('Remove non-inert local Git settings from this submodule.');
        const local = await gitText(child, [
          'config',
          '--no-includes',
          '--local',
          '--get-all',
          'core.worktree',
        ]);
        if (resolve(store, local.trimEnd()) !== (await realpath(repository))) return fail(unsafe);
        if ((await resolveCommit(child, object)) !== object)
          return fail('The pinned commit is missing. ' + initAction);
        if ((await resolveCommit(child, 'HEAD')) !== object)
          return fail('Preserve your work and check out the required commit in this submodule.');
        const entries = await treeEntries(child, object);
        if (entries.some((e) => !portable(e.path))) return fail(unsafe);
        if (readOnly && entries.some((e) => e.mode === '120000'))
          return fail('Use regular files in the read-only queue checkout.');
        const cacheKey = `${store}\0${object}\0${treeEntriesDigest(entries)}`;
        let retained: ReadonlyMap<string, Buffer> | undefined;
        if (output !== undefined || verified!.get(cacheKey) !== objectsStamp) {
          const checked = await moduleFiles(child, entries, undefined, outputBudget);
          if (checked.issue) return fail(checked.issue);
          retained = checked.retained;
          verified!.set(cacheKey, objectsStamp);
        }
        pins.push({ path: name, commit: object });
        copies.push({ child, path: name, entries, ...(retained ? { retained } : {}) });
        const nested = await walk(child, linksOf(entries), name + '/', depth + 1);
        if (nested) return nested;
        const checks: { checkout: GitRepository; isCopy: boolean }[] =
          copyRoot && include ? [] : [{ checkout: child, isCopy: false }];
        if (copyRoot) {
          const copy = { repository: join(copyRoot, name), git: target.git };
          if (!(await isInPlace({ repository: copyRoot, git: target.git }, name)))
            return fail(unsafe);
          moduleStores.set(copy, store);
          checks.push({ checkout: copy, isCopy: true });
        }
        for (const { checkout, isCopy } of checks) {
          const changed = 'Commit or set aside local changes in this submodule.';
          const index = localIndex(checkout, object, entries);
          // The source is checked too on admission, while step checkpoints inspect the active copy.
          const keep = include && checkout === checks.at(-1)!.checkout;
          if (keep) include(index, name);
          try {
            if (await index.difference(isCopy)) return fail(changed);
            if ((await index.untrackedFiles(true)).length) return fail(changed);
          } finally {
            if (!keep) await index.close();
          }
        }
      } catch {
        return fail('Local submodule data could not be read. ' + initAction);
      }
    }
    return null;
  }
  const source = {
    repository: await realpath(target.moduleSource ?? target.repository),
    git: target.git,
  };
  const issue = await walk(source, links, '', 1);
  if (!issue && output)
    for (const { child, path, entries, retained } of copies) {
      const folder = join(output, path);
      await mkdir(output, { recursive: true });
      if (
        !(await moduleDirectory(output, path, true)) ||
        (await readdir(folder)).length ||
        (retained
          ? await writeModuleFiles(child, entries, folder, retained)
          : (await moduleFiles(child, entries, folder)).issue)
      )
        throw new VerifyRefusal('tree_entry_refused');
    }
  return { pins: pins.sort((a, b) => (a.path < b.path ? -1 : 1)), issue };
}

/** The sorted paths of every gitlink (submodule) in the commit's tree. */
export async function gitlinkPaths(target: GitRepository, commit: string): Promise<string[]> {
  const listing = await gitText(target, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  const found: string[] = [];
  for (const entry of listing.split('\0')) {
    if (!entry.startsWith('160000 ')) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) throw new VerifyRefusal('git_failed');
    found.push(entry.slice(tab + 1));
  }
  return found.sort();
}

/** Whether the commit's tree holds a gitlink (a submodule) anywhere. */
export async function hasGitlink(target: GitRepository, commit: string): Promise<boolean> {
  return (await gitlinkPaths(target, commit)).length > 0;
}

// Keys of the repository's own configuration that start no program, move no path and change nothing
// that Temrax reads, looked up in Git's documentation and source and compared with the calls made
// here; everything else (filters, diff and merge drivers, includes, `core.worktree`, attribute and
// exclude files, signing programs, editors, pagers, credential helpers, submodule commands, ...)
// refuses.
const inertKeys: ReadonlySet<string> = new Set([
  'core.repositoryformatversion',
  'core.bare',
  'core.filemode',
  'core.logallrefupdates',
  'core.ignorecase',
  'core.symlinks',
  'core.longpaths',
  'core.precomposeunicode',
  'core.autocrlf',
  'core.eol',
  'core.safecrlf',
  'core.checkstat',
  'core.trustctime',
  'core.untrackedcache',
  'core.fscache',
  'core.preloadindex',
  'core.protectntfs',
  'core.protecthfs',
  'core.quotepath',
  // Both are overridden on every call.
  'core.hookspath',
  'core.fsmonitor',
  // Written by Git for Windows' bundled git-lfs on clone; changes nothing about how files are read.
  'lfs.repositoryformatversion',
  // Only `git pull` reads these. Temrax never pulls. `pull.twohead` and `pull.octopus` name a merge
  // strategy, which Git starts as a program, so they refuse.
  'pull.rebase',
  'pull.ff',
  // A fetch of Temrax names each ref. Git prunes below those alone, and it ends before that when the
  // remote does not have one of them.
  'fetch.prune',
  'fetch.prunetags',
  // They act on conflicts in a working tree. Temrax merges with `git merge-tree`, which has none.
  'rerere.enabled',
  'rerere.autoupdate',
  // Only `git push` acts on these. No package runs it, and `scripts/pinned-gate.ts` overrules them.
  'push.default',
  'push.autosetupremote',
  'push.followtags',
  // Only `git commit` reads these. All that this list guards writes with `git commit-tree`, which does
  // not. The commit of a worker's changes is no part of it: that follows the user's own settings.
  'commit.gpgsign',
  'commit.template',
  'commit.verbose',
  // Git's own upkeep, as the section `gc`. Each fetch of Temrax switches it off.
  'maintenance.auto',
  'maintenance.strategy',
]);
const inertSections: ReadonlySet<string> = new Set([
  'user',
  'extensions',
  'init',
  'gc',
  // Only the windows of `git gui` and `gitk` read it. The programs they start stand under `guitool`.
  'gui',
  'temrax',
]);
// Complete Git-documented sets for 2-part and 3-part `remote.*` and `branch.*` keys (checked
// against `git help -c` in tests). Below a plain non-empty remote or branch name, unknown keys
// (such as editor/extension metadata like `github-pr-remote`, `github-pr-owner-number`,
// `gk-merge-base`) have no effect in Git and stay inert, while every Git key that can start a
// program, select a helper/VCS, steer a proxy or pass fetch/merge options is refused.
const inertRemoteTwoPartKeys: ReadonlySet<string> = new Set(['pushdefault']);
export const documentedInertRemoteKeys: ReadonlySet<string> = new Set([
  'url',
  'pushurl',
  'fetch',
  'push',
  'tagopt',
  'prune',
  'prunetags',
  'mirror',
  'skipfetchall',
  'skipdefaultupdate',
  'followremotehead',
  'promisor',
  'advertisedas',
  'partialclonefilter',
  'negotiationrestrict',
  'negotiationinclude',
]);
export const refusedRemoteKeys: ReadonlySet<string> = new Set([
  'uploadpack',
  'receivepack',
  'vcs',
  'proxy',
  'proxyauthmethod',
  'serveroption',
]);
const inertBranchTwoPartKeys: ReadonlySet<string> = new Set([
  'autosetupmerge',
  'autosetuprebase',
  'sort',
]);
export const documentedInertBranchKeys: ReadonlySet<string> = new Set([
  'remote',
  'pushremote',
  'merge',
  'rebase',
  'description',
  'deletemerged',
]);
// `branch.<name>.mergeOptions` can pass `-s <strategy>` to invoke `git-merge-<strategy>`.
export const refusedBranchKeys: ReadonlySet<string> = new Set(['mergeoptions']);

function isInertConfigurationKey(key: string): boolean {
  if (inertKeys.has(key.toLowerCase())) return true;
  const firstDot = key.indexOf('.');
  if (firstDot <= 0) return false;
  const lastDot = key.lastIndexOf('.');
  const section = key.slice(0, firstDot).toLowerCase();
  const variable = key.slice(lastDot + 1).toLowerCase();
  if (variable.length === 0) return false;
  const subsection = lastDot > firstDot ? key.slice(firstDot + 1, lastDot) : null;
  if (section === 'remote') {
    if (subsection === null) return inertRemoteTwoPartKeys.has(variable);
    // A remote whose name looks like a URL or path can hijack `git fetch <url-or-path>`.
    if (
      subsection.length === 0 ||
      subsection === '.' ||
      subsection === '..' ||
      /[\/\\:]/u.test(subsection)
    )
      return false;
    return !refusedRemoteKeys.has(variable);
  }
  if (section === 'branch') {
    if (subsection === null) return inertBranchTwoPartKeys.has(variable);
    if (subsection.length === 0) return false;
    return !refusedBranchKeys.has(variable);
  }
  return inertSections.has(section);
}

/**
 * The keys of the repository's own configuration (local and worktree scope, includes not followed)
 * outside the inert list, sorted; an include counts as such a key.
 */
export async function untrustedConfigurationKeys(target: GitRepository): Promise<string[]> {
  const args = ['config', '--list', '-z', '--show-scope', '--no-includes'];
  const listing = requiredText(await askRepository(target, args));
  const tokens = listing.split('\0');
  const keys = new Set<string>();
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const scope = tokens[index]!;
    const key = tokens[index + 1]!.split('\n')[0]!;
    // Command scope holds this module's own `-c` settings.
    if (scope === 'command') continue;
    // An address in a key can hold a sign-in. The keys are only shown, so it is left out.
    // `name:sign-in@host:path` names no scheme. The name alone, as in `git@host:path`, is no secret.
    if (
      scope === 'local' &&
      (tokens[index + 1] === 'submodule.active\n.' ||
        /^submodule\..+\.(active|url)$/u.test(key) ||
        (key === 'core.worktree' && moduleStores.has(target)))
    )
      continue;
    if (!isInertConfigurationKey(key))
      keys.add(
        key
          .replace(/\/\/[^/]*@/gu, '//***@')
          .replace(/^([^.]*\.)[^/@:]+:(?!\/\/)[^/]*@/u, '$1***@'),
      );
  }
  return [...keys].sort();
}

/**
 * The absolute folder of the repository's common Git directory, where its refs live: the same for
 * every worktree of one repository, as Git itself names it.
 */
export async function commonDirectory(target: GitRepository): Promise<string> {
  const args = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
  const folder = requiredText(await askRepository(target, args)).replace(/\r?\n$/u, '');
  if (folder.length === 0 || /[\r\n]/u.test(folder)) throw new VerifyRefusal('git_failed');
  return folder;
}

/** Every path of the commit's tree as Git lists it recursively (no folders), sorted. */
export async function treePaths(target: GitRepository, commit: string): Promise<string[]> {
  const args = ['ls-tree', '-r', '-z', '--full-tree', '--name-only', commit];
  const listing = requiredText(await askObjects(target, [commit], args));
  return listing
    .split('\0')
    .filter((path) => path.length > 0)
    .sort();
}

/**
 * The tips of the named refs as comparable lines, one per existing ref in the order of `refs`:
 * the name, the object it names and the target of a symbolic ref. A symbolic ref whose target is
 * missing, which the listing skips, is a line of its own with no object. Two answers are equal
 * exactly when no named ref was created, moved, removed or redirected in between.
 */
export async function refTips(
  target: GitRepository,
  refs: readonly string[],
): Promise<readonly string[]> {
  const listing = await gitText(target, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(symref)',
    '--',
    ...refs,
  ]);
  const lines = new Map<string, string>();
  for (const line of listing.split('\n')) {
    const name = line.split('\0')[0]!;
    if (refs.includes(name)) lines.set(name, line);
  }
  for (const ref of refs) {
    if (lines.has(ref)) continue;
    // Not listed: absent, or a symbolic ref whose target does not exist.
    const symbolic = await runGit(target, ['symbolic-ref', '--quiet', '--', ref]);
    if (symbolic.code === 0) lines.set(ref, `${ref}\0\0${decodeText(symbolic.stdout).trim()}`);
    else if (symbolic.code !== 1) throw new VerifyRefusal('git_failed');
  }
  return refs.flatMap((ref) => (lines.has(ref) ? [lines.get(ref)!] : []));
}

/** The paths that differ between two commits, a rename as both of its paths, sorted. */
export async function changedPaths(target: GitRepository, from: string, to: string) {
  const options = ['-r', '-z', '--no-renames', '--no-ext-diff', '--name-only'];
  const listing = requiredText(
    await askObjects(target, [from, to], ['diff-tree', ...options, from, to]),
  );
  return listing
    .split('\0')
    .filter((path) => path.length > 0)
    .sort();
}

/** The blob of a regular file at a commit, or `null` when the path names none. */
export async function fileBlob(
  target: GitRepository,
  commit: string,
  path: string,
): Promise<string | null> {
  const listing = await gitText(target, ['ls-tree', '-z', '--full-tree', commit, '--', path]);
  const entries = listing.split('\0').filter((entry) => entry.length > 0);
  if (entries.length !== 1) return null;
  const match = /^100(?:644|755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t(.*)$/su.exec(entries[0]!);
  if (!match || match[2] !== path) return null;
  // `ls-tree` names the type the mode implies; a forged tree can point a file entry at a tag.
  return (await objectTypes(target, [match[1]!])).get(match[1]!) === 'blob' ? match[1]! : null;
}

/** The real type (never peeled) and byte size of each object, or `missing` with size `0`. */
export async function objectHeaders(
  target: GitRepository,
  objects: readonly string[],
): Promise<Map<string, { readonly type: string; readonly size: number }>> {
  const headers = new Map<string, { readonly type: string; readonly size: number }>();
  if (objects.length === 0) return headers;
  const listing = await gitText(
    target,
    ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
    Buffer.from(objects.join('\n') + '\n', 'utf8'),
  );
  for (const line of listing.split('\n').filter((text) => text.length > 0)) {
    const [object, type, sizeText] = line.split(' ');
    if (object === undefined || type === undefined) continue;
    if (type === 'missing') {
      headers.set(object, { type, size: 0 });
      continue;
    }
    const size = Number(sizeText);
    if (Number.isSafeInteger(size) && size >= 0) headers.set(object, { type, size });
  }
  return headers;
}

/** The real type of each object (never peeled), or `missing`. */
export async function objectTypes(
  target: GitRepository,
  objects: readonly string[],
): Promise<Map<string, string>> {
  const headers = await objectHeaders(target, objects);
  return new Map([...headers].map(([object, info]) => [object, info.type]));
}

/**
 * The real type (never peeled) and the bytes of one object, read together by one `cat-file --batch`;
 * `null` when the object is missing. The answer must be exactly the header that names the object,
 * then as many bytes as the header says, then a line feed.
 */
export async function objectContent(
  target: GitRepository,
  object: string,
): Promise<{ readonly type: string; readonly bytes: Buffer } | null> {
  if (!objectIdPattern.test(object)) throw new VerifyRefusal('git_failed');
  const answer = await runGit(target, ['cat-file', '--batch'], Buffer.from(object + '\n', 'utf8'));
  if (answer.code !== 0) throw new VerifyRefusal('git_failed');
  const output = answer.stdout;
  const lineEnd = output.indexOf(0x0a);
  if (lineEnd < 0) throw new VerifyRefusal('git_failed');
  const header = decodeText(output.subarray(0, lineEnd));
  if (header === object + ' missing' && output.length === lineEnd + 1) return null;
  const match = /^([0-9a-f]{40}|[0-9a-f]{64}) ([a-z]+) (0|[1-9][0-9]{0,14})$/u.exec(header);
  if (!match || match[1] !== object) throw new VerifyRefusal('git_failed');
  const start = lineEnd + 1;
  const end = start + Number(match[3]);
  if (output.length !== end + 1 || output[end] !== 0x0a) throw new VerifyRefusal('git_failed');
  return { type: match[2]!, bytes: output.subarray(start, end) };
}

/** The bytes of an object that is a blob itself; anything else (a tag, a tree) refuses. */
export async function blobBytes(target: GitRepository, blob: string): Promise<Buffer> {
  const content = await objectContent(target, blob);
  if (content?.type !== 'blob') throw new VerifyRefusal('git_failed');
  return content.bytes;
}

/**
 * The bytes of several objects that are blobs themselves, by object, read by one `cat-file
 * --batch`. The answer must hold, for each object in the order asked, exactly the header that names
 * it as a blob, as many bytes as the header says and a line feed, and nothing after the last.
 */
export function blobContents(
  target: GitRepository,
  blobs: readonly string[],
): Promise<Map<string, Buffer>> {
  return typedContents(target, blobs, 'blob');
}

/** The raw bytes of several objects that are commits themselves, read as `blobContents` reads. */
export function commitContents(
  target: GitRepository,
  commits: readonly string[],
): Promise<Map<string, Buffer>> {
  return typedContents(target, commits, 'commit');
}

/** One answer of `cat-file --batch`: its header, and the object with its bytes where it names one. */
function batchEntry(output: Buffer, start: number) {
  const lineEnd = output.indexOf(0x0a, start);
  if (lineEnd < 0) throw new VerifyRefusal('git_failed');
  const header = decodeText(output.subarray(start, lineEnd));
  const match = /^([0-9a-f]{40}|[0-9a-f]{64}) ([a-z]+) (0|[1-9][0-9]{0,14})$/u.exec(header);
  if (!match) return { header, type: null, end: lineEnd + 1 };
  const end = lineEnd + 1 + Number(match[3]);
  if (end >= output.length || output[end] !== 0x0a) throw new VerifyRefusal('git_failed');
  const bytes = output.subarray(lineEnd + 1, end);
  return { header, object: match[1]!, type: match[2]!, bytes, end: end + 1 };
}

async function typedContents(
  target: GitRepository,
  objects: readonly string[],
  type: 'blob' | 'commit',
): Promise<Map<string, Buffer>> {
  const contents = new Map<string, Buffer>();
  const asked = [...new Set(objects)];
  if (asked.length === 0) return contents;
  if (!asked.every((object) => objectIdPattern.test(object))) throw new VerifyRefusal('git_failed');
  const answer = await runGit(
    target,
    ['cat-file', '--batch'],
    Buffer.from(asked.join('\n') + '\n', 'utf8'),
  );
  if (answer.code !== 0) throw new VerifyRefusal('git_failed');
  const output = answer.stdout;
  let start = 0;
  for (const object of asked) {
    const entry = batchEntry(output, start);
    if (entry.type !== type || entry.object !== object) throw new VerifyRefusal('git_failed');
    contents.set(object, entry.bytes);
    start = entry.end;
  }
  if (start !== output.length) throw new VerifyRefusal('git_failed');
  return contents;
}

/** Whether a line (counted from 1) of a versioned regular text file at a commit exists and is not blank. */
export async function hasLine(
  target: GitRepository,
  commit: string,
  path: string,
  line: number,
): Promise<boolean> {
  const blob = await fileBlob(target, commit, path);
  if (blob === null) return false;
  const bytes = await blobBytes(target, blob);
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    // A file that is not UTF-8 text has no line to name.
    return false;
  }
  const found = text.split('\n')[line - 1];
  return found !== undefined && found.trim().length > 0;
}

/** Read a single origin as data only. The caller must confirm the host independently. */
export async function githubRemote(target: GitRepository) {
  const args = ['config', '--no-includes', '--null', '--get-all', 'remote.origin.url'];
  const read = await askRepository(target, args, decided);
  if (read.code === 1) return undefined;
  if (read.code !== 0) throw new VerifyRefusal('git_failed');
  const url = decodeText(read.stdout);
  return url.endsWith('\0') ? parseGithubOrigin(url.slice(0, -1)) : null;
}

/** Read a single checkout's branch and GitHub origin. Never return an arbitrary remote URL. */
export async function githubCheckout(target: GitRepository, expected = 'github.com') {
  if ((await untrustedConfigurationKeys(target)).length) return null;
  const prefix = await askRepository(target, ['rev-parse', '--show-prefix']);
  if (requiredText(prefix).trimEnd() !== '') return null;
  const remote = await githubRemote(target);
  if (remote?.host !== expected) return null;
  const ref = await gitText(target, ['symbolic-ref', '--quiet', 'HEAD']);
  const branch = /^refs\/heads\/([^\r\n]+)\r?\n$/u.exec(ref)?.[1];
  const head = await resolveCommit(target, 'HEAD');
  return head && branch ? { name: remote.name, branch, head } : null;
}
