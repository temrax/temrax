// Install the main checkout's hooks for the selected worktree. --check reads the full
// registration list unless scoped by --worktree. Only --all and --switch repair neighbours.
// The session formats report failures through JSON and exit successfully.
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  statSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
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
  'lib/record-refs.ts',
  'lib/search-list.ts',
  'lists/general.txt',
] as const;
const HOOKS_PATH_KEY = 'core.hooksPath';
const PRIVATE_CHECK_KEY = 'temrax.privateCheck';
const CALL_MS = 10_000;
const START_MS = 30_000;
const WRITE_ATTEMPTS = 3;
const RETRY_MS = 250;
const IS_WINDOWS = process.platform === 'win32';
const MINIMUM_GIT: readonly [number, number] = [2, 36];

class BootstrapFailed extends Error {
  override readonly name = 'BootstrapFailed';
}

interface Options {
  readonly checkOnly: boolean;
  readonly allowSwitch: boolean;
  readonly all: boolean;
  readonly worktree?: string;
}
interface Report {
  readonly notes: string[];
  readonly problems: string[];
  kept?: boolean;
  verified?: number;
}
class LockBusy extends BootstrapFailed {}
class Git {
  readonly deadline: number;
  constructor(full: boolean) {
    this.deadline = full ? Infinity : performance.now() + START_MS;
  }
  timeout(): number {
    const remaining = Math.ceil(this.deadline - performance.now());
    if (remaining <= 0) throw new BootstrapFailed('session start timeout');
    return Math.min(remaining, CALL_MS);
  }
  run(cwd: string, args: string[], optional = false): string | undefined {
    const result = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: this.timeout(),
    });
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT')
      throw new BootstrapFailed(isExistingFolder(cwd) ? 'Git not found' : 'working folder is gone');
    if (code === 'ETIMEDOUT') throw new BootstrapFailed('git ' + args[0] + ' timeout');
    if (result.error) throw new BootstrapFailed('git could not run (' + result.error.message + ')');
    if (result.status === 0) return result.stdout;
    if (optional && result.status === 1) return undefined;
    if (
      args.includes('--replace-all') &&
      (result.status === 4 || /could not lock|cannot lock|unable to lock/i.test(result.stderr))
    )
      throw new LockBusy(
        `git config failed to write (exit ${result.status}). Check the config.lock or config.worktree.lock file`,
      );
    throw new BootstrapFailed('git ' + args[0] + ' failed (exit ' + result.status + ')');
  }
  output(cwd: string, ...args: string[]): string {
    return this.run(cwd, args)!;
  }
}

/** Removes the one line break Git appends to a single answer, nothing more. */
function withoutFinalNewline(output: string): string {
  return output.endsWith('\n') ? output.slice(0, -1) : output;
}

function requireGitVersion(git: Git, cwd: string): void {
  const match = /git version (\d+)\.(\d+)/.exec(git.output(cwd, 'version'));
  const [major, minor] = [Number(match?.[1] ?? 0), Number(match?.[2] ?? 0)];
  const [needMajor, needMinor] = MINIMUM_GIT;
  if (major < needMajor || (major === needMajor && minor < needMinor)) {
    throw new BootstrapFailed(`Git ${needMajor}.${needMinor} or later is needed`);
  }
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

function fileId(file: string): string {
  const stat = lstatSync(file, { bigint: true });
  return stat.dev + ':' + stat.ino;
}

function topFolder(cwd: string): string {
  let folder = realpathSync.native(cwd);
  while (!existsSync(path.join(folder, '.git'))) {
    const parent = path.dirname(folder);
    if (parent === folder) throw new BootstrapFailed('no worktree found');
    folder = parent;
  }
  return folder;
}

function snapshot(folder: string) {
  const first = fileId(folder);
  const entry = path.join(folder, '.git');
  const second = fileId(entry);
  return () => {
    if (fileId(folder) !== first || fileId(entry) !== second)
      throw new BootstrapFailed(shown(folder) + ' or its .git entry changed');
  };
}
function absolute(folder: string): boolean {
  return path.isAbsolute(folder) && (!IS_WINDOWS || path.parse(folder).root.length > 1);
}

function registrationTarget(dir: string): string {
  const raw = withoutFinalNewline(readFileSync(path.join(dir, 'gitdir'), 'utf8'));
  if (!raw || path.basename(raw) !== '.git')
    throw new BootstrapFailed('invalid worktree registration');
  return path.resolve(dir, raw);
}

interface Identity {
  readonly folder: string;
  readonly dir: string;
  readonly common: string;
  readonly hooks: string;
}

/** The first fields must name this checkout. Keep embedded newlines in the final hook path. */
function identify(git: Git, folder: string, listedDir?: string): Identity {
  const raw = withoutFinalNewline(
    git.output(
      folder,
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--absolute-git-dir',
      '--git-common-dir',
      '--git-path',
      'hooks',
    ),
  );
  // The full check already knows the registered names, including any embedded newline.
  const prefix = listedDir ? slashed(folder) + '\n' + slashed(listedDir) + '\n' : undefined;
  const [top, dir, common, ...rest] =
    prefix && raw.startsWith(prefix)
      ? [folder, listedDir, ...raw.slice(prefix.length).split('\n')]
      : raw.split('\n');
  if (
    !top ||
    !dir ||
    !common ||
    !rest.length ||
    ![top, dir, common].every(absolute) ||
    !isSameFolder(top, folder) ||
    path.basename(common) !== '.git'
  )
    throw new BootstrapFailed('Git did not identify the worktree');
  const dot = path.join(folder, '.git');
  if (isSameFolder(dir, common)) {
    if (!isSameFolder(folder, path.dirname(common)) || !isSameFolder(dot, common))
      throw new BootstrapFailed('wrong main checkout');
  } else {
    if (
      !isSameFolder(path.dirname(dir), path.join(common, 'worktrees')) ||
      !lstatSync(dir).isDirectory() ||
      !lstatSync(dot).isFile() ||
      !isSameFolder(path.dirname(registrationTarget(dir)), folder)
    )
      throw new BootstrapFailed(
        'the worktree registration does not point back to ' + shown(folder),
      );
  }
  if (listedDir && !isSameFolder(dir, listedDir)) throw new BootstrapFailed('registration changed');
  return { folder, dir, common, hooks: rest.join('\n') };
}

interface Setting {
  readonly scope: string;
  readonly origin: string;
  readonly value: string;
}
interface Checkout extends Identity {
  readonly settings: Setting[];
}
function settings(git: Git, id: Identity): Checkout {
  const raw = git.run(
    id.folder,
    [
      'config',
      '--includes',
      '--show-scope',
      '--show-origin',
      '--type=path',
      '-z',
      '--get-all',
      HOOKS_PATH_KEY,
    ],
    true,
  );
  const values: Setting[] = [];
  if (raw !== undefined) {
    const fields = raw.split('\0');
    if (fields.pop() !== '' || fields.length % 3)
      throw new BootstrapFailed('incomplete Git configuration');
    for (let i = 0; i < fields.length; i += 3)
      values.push({ scope: fields[i]!, origin: fields[i + 1]!, value: fields[i + 2]! });
  }
  return { ...id, settings: values };
}
function scopeValues(tree: Checkout, scope: string): Setting[] {
  return tree.settings.filter((entry) => entry.scope === scope);
}
function right(value: string | undefined, expected: string): boolean {
  return value !== undefined && absolute(value) && isSameFolder(value, expected);
}

function verify(tree: Checkout, expected: string, report: Report) {
  const last = new Map(tree.settings.map((entry) => [entry.scope, entry]));
  const label = shown(tree.folder) + ': ';
  if (!last.has('local')) report.problems.push(label + 'shared core.hooksPath missing');
  for (const setting of last.values()) {
    if (!right(setting.value, expected))
      report.problems.push(
        label + setting.scope + ' core.hooksPath differs (' + shown(setting.origin) + ')',
      );
  }
  if (!right(tree.hooks, expected))
    report.problems.push(label + "Git's hooks folder is not the expected one");
  if (!report.kept && missingHookFiles(tree.hooks, HOOK_ENTRIES).length)
    report.problems.push(
      label +
        'Git runs no hooks there; run this bootstrap from the main worktree, or merge main into the branch of that worktree',
    );
}

function verifyPrivateCheck(git: Git, folder: string, report: Report) {
  const value = git.run(folder, ['config', '--get', PRIVATE_CHECK_KEY], true);
  if (value === undefined) {
    report.notes.push(PRIVATE_CHECK_KEY + ' not set: the general part of the search list runs');
  } else if (!value.trim() || !isRegularFile(path.resolve(folder, withoutFinalNewline(value)))) {
    report.problems.push(PRIVATE_CHECK_KEY + ' is set but its file is missing: every hook blocks');
  } else
    report.notes.push(PRIVATE_CHECK_KEY + ' set: the private part of the search list runs too');
}

function readPair(git: Git, folder: string, listedDir?: string) {
  const id = identify(git, folder, listedDir);
  const target = settings(git, id);
  const main = isSameFolder(id.dir, id.common)
    ? target
    : settings(git, identify(git, path.dirname(id.common)));
  if (!isSameFolder(main.dir, id.common) || !isSameFolder(main.common, id.common))
    throw new BootstrapFailed('cannot confirm the main checkout');
  return { target, main };
}

function requireWritableConfig(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  // On Linux, lockless lstat racing with Git's atomic rename of config.lock can observe
  // the replaced regular inode with nlink === 0. Retry so we re-read and check the new inode.
  if (stat.isFile() && stat.nlink === 0)
    throw new LockBusy(path.basename(file) + ' changed while checking; retry');
  if (!stat.isFile() || stat.nlink !== 1)
    throw new BootstrapFailed('refusing to write a linked ' + path.basename(file));
}

function repair(git: Git, pair: ReturnType<typeof readPair>, options: Options, report: Report) {
  const { target, main } = pair;
  const hooks = slashed(path.join(main.folder, HOOKS_FOLDER));
  const shared = scopeValues(main, 'local');
  const current = shared.at(-1)?.value;
  const kept =
    current !== undefined &&
    absolute(current) &&
    isExistingFolder(current) &&
    !right(current, hooks) &&
    !options.allowSwitch;
  const expected = kept ? current : hooks;
  report.kept = kept;
  if (kept)
    report.notes.push(
      'repository-level core.hooksPath points to another existing hook folder; kept (switching to .githooks needs --switch)',
    );
  const missing = missingHookFiles(hooks);
  if (missing.length) {
    report.problems.push(incompleteHooks(missing));
    return { changed: false, expected };
  }
  if (options.checkOnly) return { changed: false, expected };
  const own = scopeValues(target, 'worktree');
  const writeOwn = own.length > 0 && (own.length !== 1 || !right(own[0]?.value, expected));
  if (writeOwn) requireWritableConfig(path.join(target.dir, 'config.worktree'));
  let changed = false;
  if (!kept && (shared.length !== 1 || !right(current, expected))) {
    requireWritableConfig(path.join(main.common, 'config'));
    git.output(main.folder, 'config', '--local', '--replace-all', HOOKS_PATH_KEY, expected);
    report.notes.push('repository-level core.hooksPath set to .githooks of the main worktree');
    changed = true;
  }
  if (writeOwn) {
    git.output(target.folder, 'config', '--worktree', '--replace-all', HOOKS_PATH_KEY, expected);
    report.notes.push(shown(target.folder) + ': worktree-level core.hooksPath fixed');
    changed = true;
  }
  return { changed, expected };
}

function checkTarget(
  git: Git,
  folder: string,
  options: Options,
  report: Report,
  listedDir?: string,
) {
  const unchanged = snapshot(folder);
  for (let attempt = 1; ; attempt++) {
    let pair = readPair(git, folder, listedDir);
    const mainUnchanged = snapshot(pair.main.folder);
    try {
      unchanged();
      const { expected, changed } = repair(git, pair, options, report);
      // A concurrent installer can finish between any two Git reads of `readPair`
      // (within one worktree or between target and main). If `main` already has the
      // expected shared value while either view is still stale, confirm both views
      // fresh just as after our own write.
      const installed =
        !options.checkOnly &&
        report.problems.length === 0 &&
        right(scopeValues(pair.main, 'local').at(-1)?.value, expected) &&
        [pair.main, pair.target].some(
          (tree) =>
            !right(tree.hooks, expected) ||
            !right(scopeValues(tree, 'local').at(-1)?.value, expected),
        );
      if (changed || installed) pair = readPair(git, folder, listedDir);
      verify(pair.target, expected, report);
      if (pair.main !== pair.target) verify(pair.main, expected, report);
      verifyPrivateCheck(git, folder, report);
      mainUnchanged();
      unchanged();
      git.timeout();
      return;
    } catch (error) {
      if (!(error instanceof LockBusy) || attempt >= WRITE_ATTEMPTS) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
      mainUnchanged();
      unchanged();
    }
  }
}

interface WorktreeEntry {
  readonly folder: string;
  readonly isBare: boolean;
  readonly isPrunable: boolean;
}

/** Parses `git worktree list --porcelain -z`: NUL-terminated lines, an empty line ends a record. */
function listWorktrees(git: Git, cwd: string): WorktreeEntry[] {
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
  for (const line of git.output(cwd, 'worktree', 'list', '--porcelain', '-z').split('\0')) {
    if (line === '') close();
    else lines.push(line);
  }
  close();
  return entries;
}

function key(folder: string) {
  const resolved = path.resolve(folder);
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}
function reason(error: unknown) {
  return error instanceof Error ? error.message : 'unknown error';
}

function registrations(common: string, report: Report) {
  const root = path.join(common, 'worktrees');
  const dirs = new Map<string, string>();
  if (!lstatSync(root, { throwIfNoEntry: false })) return dirs;
  for (const name of readdirSync(root)) {
    const dir = path.join(root, name);
    try {
      const folder = key(path.dirname(registrationTarget(dir)));
      if (dirs.has(folder)) throw new BootstrapFailed('duplicate registration');
      dirs.set(folder, dir);
    } catch (error) {
      report.problems.push(shown(dir) + ': unknown registration (' + reason(error) + ')');
    }
  }
  return dirs;
}

function checkAll(git: Git, cwd: string, options: Options, report: Report) {
  const { common } = identify(git, topFolder(cwd));
  const main = path.dirname(common);
  const dirs = registrations(common, report);
  let unknown = report.problems.length,
    checked = 0,
    wrong = 0,
    gone = 0;
  const entries = listWorktrees(git, main);
  if (!entries[0] || !isSameFolder(entries[0].folder, main))
    throw new BootstrapFailed('main checkout missing from list');
  const disappeared = new Map<string, string>();
  for (const [index, entry] of entries.entries()) {
    const { folder } = entry;
    const dir = index === 0 ? common : dirs.get(key(folder));
    if (index !== 0) dirs.delete(key(folder));
    process.stderr.write('Checking worktree ' + (index + 1) + ' of ' + entries.length + '\n');
    if (entry.isBare || !dir) {
      report.problems.push(shown(folder) + ': unknown registration');
      unknown++;
      continue;
    }
    if (!isExistingFolder(folder)) {
      disappeared.set(entry.folder, dir);
      continue;
    }
    const local: Report = { notes: [], problems: [] };
    try {
      checkTarget(git, folder, options, local, dir);
    } catch (error) {
      if (!isExistingFolder(folder)) {
        disappeared.set(entry.folder, dir);
        continue;
      }
      report.problems.push(shown(folder) + ': unknown (' + reason(error) + ')');
      unknown++;
      continue;
    }
    if (local.kept) report.kept = true;
    if (local.problems.length) {
      wrong++;
      report.problems.push(...local.problems);
    } else checked++;
  }
  for (const dir of dirs.values()) {
    if (lstatSync(dir, { throwIfNoEntry: false })) {
      report.problems.push(shown(dir) + ': registration missing from list');
      unknown++;
    } else gone++;
  }
  if (disappeared.size) {
    const final = new Map(listWorktrees(git, main).map((entry) => [key(entry.folder), entry]));
    for (const [folder, dir] of disappeared) {
      const entry = final.get(key(folder));
      if (entry?.isPrunable || (!entry && !lstatSync(dir, { throwIfNoEntry: false }))) {
        gone++;
        report.notes.push(shown(folder) + ': gone');
      } else {
        unknown++;
        report.problems.push(shown(folder) + ': registered but unreadable');
      }
    }
  }
  report.verified = checked;
  report.notes.push(
    'Registrations at the start only. Checked ' +
      checked +
      ', wrong ' +
      wrong +
      ', gone ' +
      gone +
      ', unknown ' +
      unknown +
      '.',
  );
}

export function bootstrap(cwd: string, options: Options): Report {
  const report: Report = { notes: [], problems: [] };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) {
    if (process.env[name] !== undefined) throw new BootstrapFailed(name + ' must be unset');
  }
  const git = new Git(options.all);
  const folder = options.worktree
    ? realpathSync.native(path.resolve(cwd, options.worktree))
    : topFolder(cwd);
  const unchanged = snapshot(folder);
  requireGitVersion(git, folder);
  if (options.all) checkAll(git, folder, options, report);
  else checkTarget(git, folder, options, report);
  unchanged();
  return report;
}

function parseOptions(args: string[]): Options {
  const flags = new Set<string>();
  let worktree: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--worktree') {
      if (worktree || !args[i + 1] || args[i + 1]!.startsWith('--'))
        throw new BootstrapFailed('provide one worktree folder');
      worktree = args[++i];
      continue;
    }
    if (!['--check', '--switch', '--all', '--claude-hook', '--antigravity-hook'].includes(arg))
      throw new BootstrapFailed('unknown option ' + arg);
    flags.add(arg);
  }
  const checkOnly = flags.has('--check'),
    allowSwitch = flags.has('--switch');
  const session = flags.has('--claude-hook') || flags.has('--antigravity-hook');
  if (flags.has('--claude-hook') && flags.has('--antigravity-hook'))
    throw new BootstrapFailed('choose one session hook format');
  if ((flags.has('--all') || allowSwitch) && (session || worktree || checkOnly))
    throw new BootstrapFailed('incompatible full repair options');
  return {
    checkOnly,
    allowSwitch,
    worktree,
    all: allowSwitch || flags.has('--all') || (checkOnly && !worktree && !session),
  };
}

function summary(report: Report): string {
  let verdict = 'Git hooks: verified for this worktree.';
  if (report.problems.length)
    verdict =
      'Git hooks: FAILED. Commits and pushes may run unchecked; fix this before the first commit.';
  else if (report.kept)
    verdict =
      'Git hooks: another hook folder is configured and was kept. The Temrax checks do not run here.';
  else if (report.verified !== undefined)
    verdict = 'Git hooks: verified for all ' + report.verified + ' worktrees.';
  return [verdict, ...report.problems.map((p) => 'problem: ' + p), ...report.notes].join('\n');
}

function printClaudeHookResult(report: Report): void {
  const text = summary(report);
  const output: Record<string, unknown> = {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text },
  };
  if (report.problems.length > 0 || report.kept) output['systemMessage'] = text;
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

function antigravity(report?: Report) {
  let systemMessage = 'Git hooks verified.';
  if (!report)
    systemMessage =
      'Git hook check incomplete: this worktree was not checked. Merge main into its branch and start the session again.';
  else if (report.problems.length)
    systemMessage =
      'Git hook check failed. Run node scripts/bootstrap-hooks.ts before committing or pushing.';
  else if (report.kept)
    systemMessage = 'Another hook folder is configured. The Temrax checks do not run here.';
  process.stdout.write(
    JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage } }] }) + '\n',
  );
  return 0;
}
function main(): number {
  const args = process.argv.slice(2);
  const adapter = args.includes('--antigravity-hook');
  let report: Report;
  try {
    const options = parseOptions(args);
    if (adapter && !options.worktree) return antigravity();
    report = bootstrap(process.cwd(), options);
  } catch (error) {
    report = { notes: [], problems: [reason(error)] };
  }
  if (adapter) return antigravity(report);
  if (args.includes('--claude-hook')) {
    printClaudeHookResult(report);
    return 0;
  }
  (report.problems.length ? process.stderr : process.stdout).write(summary(report) + '\n');
  return report.problems.length ? 1 : 0;
}
if (import.meta.main) process.exitCode = main();
