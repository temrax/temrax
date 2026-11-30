// Sets and verifies `core.hooksPath` for the repository and every live worktree.
//
//   node scripts/bootstrap-hooks.ts [--check] [--switch] [--claude-hook]
//
// The hooks are the `.githooks/` folder of the main worktree, as an absolute path: every worktree
// runs the checks of the main worktree, also one whose branch predates the hooks, and never a
// version it edits itself. A repository-level value that points to another existing hook folder is
// left in place and reported, unless `--switch` is given: that folder may be a control the owner
// set up, and replacing it is the owner's decision. A worktree-level value (`config.worktree`,
// which some clients write) always follows the repository-level value. Every live worktree is
// verified: effective value, its origin, and whether the hook entry files exist there.
//
//   --check        change nothing; exit 1 if the state is not right
//   --switch       replace a foreign repository-level hook folder
//   --claude-hook  print the result as JSON for a Claude Code SessionStart hook
//
// Exit codes: 0 hooks active as expected (also when a foreign hook folder was kept), 1 failed.
// With --claude-hook the exit code is always 0 and a failure is a warning shown to user and agent.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import path from 'node:path';

const HOOKS_FOLDER = '.githooks';
const HOOK_ENTRIES = ['pre-commit', 'pre-merge-commit', 'commit-msg', 'pre-push'] as const;
// Everything the hooks need at run time; a folder without one of them must never be installed.
const HOOK_RUNTIME = [
  ...HOOK_ENTRIES,
  'temrax-hook.ts',
  'lib/checks.ts',
  'lib/gitleaks.ts',
  'lib/process.ts',
  'lib/report.ts',
  'lib/search-list.ts',
  'lists/general.txt',
  'lists/exceptions.txt',
] as const;
const HOOKS_PATH_KEY = 'core.hooksPath';
const PRIVATE_CHECK_KEY = 'temrax.privateCheck';
const WORKTREE_CONFIG_KEY = 'extensions.worktreeConfig';
const IS_WINDOWS = process.platform === 'win32';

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
  if (result.status !== 0) throw new BootstrapFailed(`git ${args.join(' ')} failed`);
  return result.stdout.trim();
}

/** All values of a path key in one scope, read as Git reads them (includes followed, `~` expanded). */
function configValues(scope: '--local' | '--worktree', key: string, cwd: string): string[] {
  // NUL-delimited and untrimmed: a value with a line break or trailing space is another folder.
  const result = runGit(
    ['config', scope, '--includes', '--type=path', '-z', '--get-all', key],
    cwd,
  );
  if (result.status === 1) return [];
  if (result.status !== 0) throw new BootstrapFailed(`git config ${scope} ${key} failed`);
  return result.stdout.split('\0').slice(0, -1);
}

function writeConfigValue(scope: '--local' | '--worktree', value: string, cwd: string): void {
  gitOutput(['config', scope, '--replace-all', HOOKS_PATH_KEY, value], cwd);
}

/** Forward slashes for display and for the value written on Windows; a no-op elsewhere. */
function slashed(folder: string): string {
  return IS_WINDOWS ? folder.replace(/\\/g, '/') : folder;
}

/**
 * Compares folders as the file system does: on Windows `\` and `/` are both separators and case
 * does not matter; elsewhere a backslash is an ordinary character and case matters.
 */
function isSameFolder(left: string, right: string, base: string): boolean {
  const normalise = (folder: string): string => {
    const resolved = slashed(path.resolve(base, folder));
    return IS_WINDOWS ? resolved.replace(/\/+$/, '').toLowerCase() : resolved;
  };
  return normalise(left) === normalise(right);
}

interface WorktreeEntry {
  readonly folder: string;
  readonly isBare: boolean;
  readonly isPrunable: boolean;
}

function listWorktrees(cwd: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  for (const block of gitOutput(['worktree', 'list', '--porcelain'], cwd).split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const folder = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
    if (!folder) continue;
    entries.push({
      folder,
      isBare: lines.includes('bare'),
      isPrunable: lines.some((line) => line.startsWith('prunable')),
    });
  }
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

function isExistingFolder(folder: string): boolean {
  try {
    return statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

function usesWorktreeConfig(cwd: string): boolean {
  const result = runGit(['config', '--get', '--type=bool', WORKTREE_CONFIG_KEY], cwd);
  return result.status === 0 && result.stdout.trim() === 'true';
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
  const values = configValues('--local', HOOKS_PATH_KEY, mainFolder);
  const current = values.at(-1);
  const missing = missingHookFiles(target);
  // A relative value resolves inside each worktree, where an older branch may lack the folder; it
  // is never kept, only an absolute value counts as set.
  const isAbsolute = current !== undefined && path.isAbsolute(current);
  if (
    values.length === 1 &&
    current !== undefined &&
    isAbsolute &&
    isSameFolder(current, target, mainFolder)
  ) {
    if (missing.length > 0) report.problems.push(incompleteHooks(missing));
    return { expected: target, mayWrite: missing.length === 0 };
  }
  const isForeign =
    current !== undefined &&
    isAbsolute &&
    !isSameFolder(current, target, mainFolder) &&
    isExistingFolder(current);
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
    return { expected: current ?? target, mayWrite: false };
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

/** Makes a worktree-level value, if the repository reads one, equal to the expected value. */
function settleWorktreeLevel(
  folder: string,
  expected: string,
  options: Options,
  report: Report,
): void {
  if (!usesWorktreeConfig(folder)) return;
  const values = configValues('--worktree', HOOKS_PATH_KEY, folder);
  if (values.length === 0) return;
  const [only] = values;
  if (values.length === 1 && only !== undefined && path.isAbsolute(only)) {
    if (isSameFolder(only, expected, folder)) return;
  }
  if (options.checkOnly) {
    report.problems.push(`worktree-level ${HOOKS_PATH_KEY} differs in ${slashed(folder)}`);
    return;
  }
  writeConfigValue('--worktree', expected, folder);
  report.notes.push(`worktree-level ${HOOKS_PATH_KEY} fixed in ${slashed(folder)}`);
}

/**
 * Shows the effective value of one worktree, where it comes from and whether the hook entry files
 * exist there. Git silently runs no hooks when the folder lacks them, so that is a failure.
 */
function verifyWorktree(folder: string, expected: string, report: Report): void {
  const result = runGit(
    ['config', '--show-origin', '--type=path', '-z', '--get', HOOKS_PATH_KEY],
    folder,
  );
  // With -z the output is `<origin>\0<value>\0`; the value is kept exactly as Git uses it.
  const [origin = '', value = ''] = result.status === 0 ? result.stdout.split('\0') : [];
  if (value === '') {
    report.problems.push(`${slashed(folder)}: ${HOOKS_PATH_KEY} is not set`);
    return;
  }
  // The files are checked in the folder Git itself would use; slashes change only on Windows.
  const resolved = slashed(path.resolve(folder, value));
  const missing = missingHookFiles(path.resolve(folder, value), HOOK_ENTRIES);
  const entries =
    missing.length === 0 ? 'entry files present' : `entry files: ${missing.join(', ')}`;
  report.notes.push(`${slashed(folder)}: ${HOOKS_PATH_KEY} ${resolved} from ${origin}; ${entries}`);
  if (!path.isAbsolute(value)) {
    report.problems.push(`${slashed(folder)}: effective ${HOOKS_PATH_KEY} is relative`);
  } else if (!isSameFolder(value, expected, folder)) {
    report.problems.push(`${slashed(folder)}: effective ${HOOKS_PATH_KEY} is not the expected one`);
  }
  if (missing.length > 0) {
    report.problems.push(
      `${slashed(folder)}: Git runs no hooks there; run this bootstrap from the main worktree, ` +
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
  const here = gitOutput(['rev-parse', '--show-toplevel'], cwd);
  const worktrees = listWorktrees(here);
  const mainFolder = mainWorktree(worktrees);
  const target = slashed(path.join(mainFolder, HOOKS_FOLDER));
  const { expected, mayWrite } = settleRepositoryLevel(target, mainFolder, options, report);
  for (const entry of worktrees) {
    if (entry.isBare) continue;
    if (entry.isPrunable) {
      report.notes.push(`${slashed(entry.folder)}: prunable, skipped`);
      continue;
    }
    if (mayWrite) settleWorktreeLevel(entry.folder, expected, options, report);
    verifyWorktree(entry.folder, expected, report);
  }
  verifyPrivateCheck(here, report);
  return report;
}

function parseOptions(args: readonly string[]): Options {
  const known = new Set(['--check', '--switch', '--claude-hook']);
  const unknown = args.filter((arg) => !known.has(arg));
  if (unknown.length > 0) throw new BootstrapFailed(`unknown option ${unknown.join(' ')}`);
  const options = {
    checkOnly: args.includes('--check'),
    allowSwitch: args.includes('--switch'),
    claudeHook: args.includes('--claude-hook'),
  };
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

function main(): number {
  let options: Options = { checkOnly: false, allowSwitch: false, claudeHook: false };
  let report: Report;
  try {
    options = parseOptions(process.argv.slice(2));
    report = bootstrap(process.cwd(), options);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    report = { notes: [], problems: [reason] };
  }
  if (options.claudeHook) {
    // Claude Code reads the JSON only on exit 0; the failure reaches user and agent through it.
    printClaudeHookResult(report);
    return 0;
  } else {
    (report.problems.length === 0 ? process.stdout : process.stderr).write(`${summary(report)}\n`);
  }
  return report.problems.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = main();
