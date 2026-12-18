// Sets and verifies `core.hooksPath` for the repository and every live worktree.
//
//   node scripts/bootstrap-hooks.ts [--check | --switch] [--claude-hook | --antigravity-hook]
//
// The hooks are the `.githooks/` folder of the main worktree, as an absolute path: every worktree
// runs the checks of the main worktree, also one whose branch predates the hooks, and never a
// version it edits itself. A repository-level value that points to another existing hook folder is
// left in place and reported, unless `--switch` is given: that folder may be a control the owner
// set up, and replacing it is the owner's decision. A worktree-level value (`config.worktree`,
// which some clients write) always follows the repository-level value.
//
// Path rules are never rebuilt here. Git names the folder it runs hooks from
// (`rev-parse --git-path hooks`), and two folders are the same only when the file system says so
// (device and inode). Every live worktree is verified that way: Git's own hooks folder must be the
// expected one and hold the hook entry files.
//
//   --check        change nothing; exit 1 if the state is not right
//   --switch       replace a foreign repository-level hook folder
//   --claude-hook  print the result as JSON for a Claude Code SessionStart hook
//   --antigravity-hook  send the verdict as a SessionStart system message
//
// Needs Git 2.36 or later (`worktree list -z`). Exit codes: 0 hooks active as expected (also when
// a foreign hook folder was kept), 1 failed. Session hooks return 0 so the client reads the warning.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import path from 'node:path';

const HOOKS_FOLDER = '.githooks';
const HOOK_ENTRIES = ['pre-commit', 'pre-merge-commit', 'commit-msg', 'pre-push'] as const;
// Everything the hooks need at run time; a folder without one of them must never be installed.
const HOOK_RUNTIME = [
  ...HOOK_ENTRIES,
  'temrax-hook.ts',
  'lib/entry.sh',
  'lib/checks.ts',
  'lib/gitleaks.ts',
  'lib/process.ts',
  'lib/report.ts',
  'lib/search-list.ts',
  'lists/general.txt',
] as const;
const HOOKS_PATH_KEY = 'core.hooksPath';
const PRIVATE_CHECK_KEY = 'temrax.privateCheck';
const WORKTREE_CONFIG_KEY = 'extensions.worktreeConfig';
const IS_WINDOWS = process.platform === 'win32';
const MINIMUM_GIT: readonly [number, number] = [2, 36];

class BootstrapFailed extends Error {
  override readonly name = 'BootstrapFailed';
}

interface Options {
  readonly checkOnly: boolean;
  readonly allowSwitch: boolean;
  readonly claudeHook: boolean;
}

interface GitResult {
  readonly status: number;
  readonly stdout: string;
}

interface Report {
  readonly notes: string[];
  readonly problems: string[];
}

function runGit(args: readonly string[], cwd: string): GitResult {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.error) throw new BootstrapFailed(`git could not run (${result.error.message})`);
  return { status: result.status ?? -1, stdout: result.stdout };
}

function gitOutput(args: readonly string[], cwd: string): string {
  const result = runGit(args, cwd);
  if (result.status !== 0) throw new BootstrapFailed(`git ${args[0]} failed`);
  return result.stdout;
}

/** Removes the one line break Git appends to a single answer, nothing more. */
function withoutFinalNewline(output: string): string {
  return output.endsWith('\n') ? output.slice(0, -1) : output;
}

function requireGitVersion(cwd: string): void {
  const match = /git version (\d+)\.(\d+)/.exec(gitOutput(['version'], cwd));
  const [major, minor] = [Number(match?.[1] ?? 0), Number(match?.[2] ?? 0)];
  const [needMajor, needMinor] = MINIMUM_GIT;
  if (major < needMajor || (major === needMajor && minor < needMinor)) {
    throw new BootstrapFailed(`Git ${needMajor}.${needMinor} or later is needed`);
  }
}

/** All values of a path key in one scope, exactly as Git reads them (includes, `~` expanded). */
function configValues(scope: '--local' | '--worktree', cwd: string): string[] {
  const result = runGit(
    ['config', scope, '--includes', '--type=path', '-z', '--get-all', HOOKS_PATH_KEY],
    cwd,
  );
  if (result.status === 1) return [];
  if (result.status !== 0) throw new BootstrapFailed(`git config ${scope} failed`);
  return result.stdout.split('\0').slice(0, -1);
}

function writeConfigValue(scope: '--local' | '--worktree', value: string, cwd: string): void {
  gitOutput(['config', scope, '--replace-all', HOOKS_PATH_KEY, value], cwd);
}

/** The folder Git itself runs hooks from in that worktree. */
function gitHooksFolder(worktree: string): string {
  const answer = gitOutput(
    ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'],
    worktree,
  );
  return withoutFinalNewline(answer);
}

/** Device and inode identify a folder whatever its spelling: case, separators, links. */
function isSameFolder(left: string, right: string): boolean {
  try {
    const a = statSync(left, { bigint: true });
    const b = statSync(right, { bigint: true });
    return a.isDirectory() && a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function isExistingFolder(folder: string): boolean {
  try {
    return statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/** Forward slashes for the value written on Windows and for display; a no-op elsewhere. */
function slashed(folder: string): string {
  return IS_WINDOWS ? folder.replace(/\\/g, '/') : folder;
}

/** Shows a folder name with control characters made visible. */
function shown(folder: string): string {
  return JSON.stringify(slashed(folder)).slice(1, -1);
}

interface WorktreeEntry {
  readonly folder: string;
  readonly isBare: boolean;
  readonly isPrunable: boolean;
}

/** Parses `git worktree list --porcelain -z`: NUL-terminated lines, an empty line ends a record. */
function listWorktrees(cwd: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let lines: string[] = [];
  const close = (): void => {
    const head = lines[0];
    if (head?.startsWith('worktree ')) {
      entries.push({
        folder: head.slice('worktree '.length),
        isBare: lines.includes('bare'),
        isPrunable: lines.some((line) => line === 'prunable' || line.startsWith('prunable ')),
      });
    }
    lines = [];
  };
  for (const line of gitOutput(['worktree', 'list', '--porcelain', '-z'], cwd).split('\0')) {
    if (line === '') close();
    else lines.push(line);
  }
  close();
  return entries;
}

function mainWorktree(worktrees: readonly WorktreeEntry[]): string {
  const main = worktrees[0];
  if (!main || main.isBare) {
    throw new BootstrapFailed('the main worktree is missing or bare; set core.hooksPath by hand');
  }
  return main.folder;
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Lists what is wrong with a hooks folder; an empty list means it is complete. */
function missingHookFiles(folder: string, files: readonly string[] = HOOK_RUNTIME): string[] {
  const missing: string[] = [];
  for (const file of files) {
    const full = path.join(folder, file);
    if (!isRegularFile(full)) {
      missing.push(`${file} missing`);
      continue;
    }
    if (!IS_WINDOWS && HOOK_ENTRIES.some((entry) => entry === file)) {
      try {
        accessSync(full, constants.X_OK);
      } catch {
        missing.push(`${file} not executable`);
      }
    }
  }
  return missing;
}

function incompleteHooks(missing: readonly string[]): string {
  return (
    `${HOOKS_FOLDER} of the main worktree is incomplete (${missing.join(', ')}); ` +
    'update the main worktree first'
  );
}

function usesWorktreeConfig(cwd: string): boolean {
  const result = runGit(['config', '--get', '--type=bool', WORKTREE_CONFIG_KEY], cwd);
  return result.status === 0 && result.stdout.trim() === 'true';
}

/**
 * Whether a configured value is kept as the expected one. A relative value resolves inside each
 * worktree, where an older branch may lack the folder, so only an absolute value counts.
 */
function isKeptValue(value: string | undefined, expected: string): value is string {
  return value !== undefined && path.isAbsolute(value) && isSameFolder(value, expected);
}

interface RepositoryLevel {
  /** The value every worktree should end up with. */
  readonly expected: string;
  /** False when the expected folder is incomplete: then nothing is written anywhere. */
  readonly mayWrite: boolean;
}

/** Decides the repository-level value and writes it when allowed. */
function settleRepositoryLevel(
  target: string,
  mainFolder: string,
  options: Options,
  report: Report,
): RepositoryLevel {
  const values = configValues('--local', mainFolder);
  const current = values.at(-1);
  const missing = missingHookFiles(target);
  if (values.length === 1 && isKeptValue(current, target)) {
    if (missing.length > 0) report.problems.push(incompleteHooks(missing));
    return { expected: current, mayWrite: missing.length === 0 };
  }
  const isForeign =
    current !== undefined &&
    path.isAbsolute(current) &&
    isExistingFolder(current) &&
    !isSameFolder(current, target);
  if (isForeign && !options.allowSwitch) {
    report.notes.push(
      `repository-level ${HOOKS_PATH_KEY} points to another existing hook folder; kept ` +
        `(switching to ${HOOKS_FOLDER} needs --switch)`,
    );
    // While the main hook folder is incomplete nothing is written, not even worktree values.
    if (missing.length > 0) report.notes.push(incompleteHooks(missing));
    return { expected: current, mayWrite: missing.length === 0 };
  }
  if (missing.length > 0) {
    report.problems.push(incompleteHooks(missing));
    return { expected: target, mayWrite: false };
  }
  if (options.checkOnly) {
    report.problems.push(
      `repository-level ${HOOKS_PATH_KEY} is not ${HOOKS_FOLDER} of the main worktree`,
    );
    return { expected: target, mayWrite: false };
  }
  writeConfigValue('--local', target, mainFolder);
  report.notes.push(
    `repository-level ${HOOKS_PATH_KEY} set to ${HOOKS_FOLDER} of the main worktree`,
  );
  return { expected: target, mayWrite: true };
}

/** Makes a worktree-level value, if the repository reads one, follow the expected folder. */
function settleWorktreeLevel(
  folder: string,
  expected: string,
  options: Options,
  report: Report,
): void {
  if (!usesWorktreeConfig(folder)) return;
  const values = configValues('--worktree', folder);
  if (values.length === 0) return;
  if (values.length === 1 && isKeptValue(values[0], expected)) return;
  if (options.checkOnly) {
    report.problems.push(`${shown(folder)}: worktree-level ${HOOKS_PATH_KEY} differs`);
    return;
  }
  writeConfigValue('--worktree', expected, folder);
  report.notes.push(`${shown(folder)}: worktree-level ${HOOKS_PATH_KEY} fixed`);
}

/** Where the effective value comes from, for the report only. */
function effectiveOrigin(folder: string): { origin: string; value: string | undefined } {
  const result = runGit(
    ['config', '--show-origin', '--type=path', '-z', '--get', HOOKS_PATH_KEY],
    folder,
  );
  if (result.status !== 0) return { origin: '(not set)', value: undefined };
  const [origin = '', value = ''] = result.stdout.split('\0');
  return { origin, value };
}

/**
 * Asks Git which folder it runs hooks from in this worktree and checks that folder: it must be the
 * expected one and hold the entry files. Git silently runs no hooks otherwise.
 */
function verifyWorktree(folder: string, expected: string, report: Report): void {
  const hooks = gitHooksFolder(folder);
  const { origin, value } = effectiveOrigin(folder);
  const missing = missingHookFiles(hooks, HOOK_ENTRIES);
  const entries =
    missing.length === 0 ? 'entry files present' : `entry files: ${missing.join(', ')}`;
  report.notes.push(
    `${shown(folder)}: Git runs hooks from ${shown(hooks)} (${origin}); ${entries}`,
  );
  if (value === undefined) {
    report.problems.push(`${shown(folder)}: ${HOOKS_PATH_KEY} is not set`);
  } else if (!path.isAbsolute(value)) {
    report.problems.push(`${shown(folder)}: effective ${HOOKS_PATH_KEY} is relative`);
  } else if (!isSameFolder(hooks, expected)) {
    report.problems.push(`${shown(folder)}: Git's hooks folder is not the expected one`);
  }
  if (missing.length > 0) {
    report.problems.push(
      `${shown(folder)}: Git runs no hooks there; run this bootstrap from the main worktree, ` +
        'or merge main into the branch of that worktree',
    );
  }
}

function verifyPrivateCheck(cwd: string, report: Report): void {
  const result = runGit(['config', '--get', PRIVATE_CHECK_KEY], cwd);
  if (result.status === 1) {
    report.notes.push(`${PRIVATE_CHECK_KEY} not set: the general part of the search list runs`);
    return;
  }
  const file = result.stdout.trim();
  if (result.status !== 0 || file === '' || !existsSync(file)) {
    report.problems.push(`${PRIVATE_CHECK_KEY} is set but its file is missing: every hook blocks`);
    return;
  }
  report.notes.push(`${PRIVATE_CHECK_KEY} set: the private part of the search list runs too`);
}

/**
 * Settles the repository level, makes every live worktree's worktree-level value follow it and
 * verifies every live worktree, because one unprotected worktree is enough to leak.
 */
export function bootstrap(cwd: string, options: Options): Report {
  const report: Report = { notes: [], problems: [] };
  requireGitVersion(cwd);
  const worktrees = listWorktrees(cwd);
  const mainFolder = mainWorktree(worktrees);
  const target = slashed(path.join(mainFolder, HOOKS_FOLDER));
  const { expected, mayWrite } = settleRepositoryLevel(target, mainFolder, options, report);
  for (const entry of worktrees) {
    if (entry.isBare) continue;
    if (entry.isPrunable) {
      report.notes.push(`${shown(entry.folder)}: prunable, skipped`);
      continue;
    }
    if (mayWrite) settleWorktreeLevel(entry.folder, expected, options, report);
    verifyWorktree(entry.folder, expected, report);
  }
  verifyPrivateCheck(cwd, report);
  return report;
}

function parseOptions(args: readonly string[]): Options {
  const known = new Set(['--check', '--switch', '--claude-hook', '--antigravity-hook']);
  const unknown = args.filter((arg) => !known.has(arg));
  if (unknown.length > 0) throw new BootstrapFailed(`unknown option ${unknown.join(' ')}`);
  const options = {
    checkOnly: args.includes('--check'),
    allowSwitch: args.includes('--switch'),
    claudeHook: args.includes('--claude-hook'),
  };
  if (options.claudeHook && args.includes('--antigravity-hook'))
    throw new BootstrapFailed('choose one session hook format');
  if (options.checkOnly && options.allowSwitch) {
    throw new BootstrapFailed('--check and --switch exclude each other');
  }
  return options;
}

function summary(report: Report): string {
  const verdict =
    report.problems.length === 0
      ? 'Git hooks: verified.'
      : 'Git hooks: FAILED. Commits and pushes may run unchecked; fix this before the first commit.';
  return [verdict, ...report.problems.map((p) => `problem: ${p}`), ...report.notes].join('\n');
}

function printClaudeHookResult(report: Report): void {
  const text = summary(report);
  const output: Record<string, unknown> = {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text },
  };
  if (report.problems.length > 0) output['systemMessage'] = text;
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

function printAntigravityHookResult(report: Report): void {
  // Worktree names and Git diagnostics must never become system instructions.
  const systemMessage =
    report.problems.length === 0
      ? 'Git hooks verified.'
      : 'Git hook check failed. Run node scripts/bootstrap-hooks.ts --check before committing or pushing.';
  const injectSteps = [{ systemMessage: { systemMessage } }];
  process.stdout.write(`${JSON.stringify({ injectSteps })}\n`);
}

function main(): number {
  const args = process.argv.slice(2);
  let options: Options = { checkOnly: false, allowSwitch: false, claudeHook: false };
  let report: Report;
  try {
    options = parseOptions(args);
    report = bootstrap(process.cwd(), options);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    report = { notes: [], problems: [reason] };
  }
  if (args.includes('--antigravity-hook')) {
    printAntigravityHookResult(report);
    return 0;
  }
  if (options.claudeHook) {
    // Claude Code reads the JSON only on exit 0; the failure reaches user and agent through it.
    printClaudeHookResult(report);
    return 0;
  }
  (report.problems.length === 0 ? process.stdout : process.stderr).write(`${summary(report)}\n`);
  return report.problems.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = main();
