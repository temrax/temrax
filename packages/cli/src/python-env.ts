// Trust checks for Python interpreters and virtual environments:
// 1. External interpreters (`--python`, `TEMRAX_PYTHON`, external `VIRTUAL_ENV` or `CONDA_PREFIX`): regular files
//    and PEP 405 linked virtual environments whose executable, symlink chain, `pyvenv.cfg`, and
//    base `home` all resolve strictly outside the candidate checkout.
// 2. In-project virtual environments (`.venv/`, `venv/`, or active `VIRTUAL_ENV` inside the
//    checkout): accepted on the same terms as `node_modules` and `uv run` only when Git tracks
//    nothing in the folder, a committed project `.gitignore` ignores it, it holds a regular
//    `pyvenv.cfg` whose `home` resolves strictly outside the checkout, any interpreter symlink
//    resolves outside the checkout, and it is either active or the sole venv in the checkout.
import { execFileSync } from 'node:child_process';
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, posix, relative, resolve, sep } from 'node:path';
import { checkProvenance, type GitRepository } from '@temrax/verify';
import { condaProgram, ownsCondaFolder, requireCondaPytest, type CondaOwnership } from './conda.ts';
import { CliRefusal } from './outcome.ts';

const MAXIMUM_PYVENV_BYTES = 64 * 1024;
const MAXIMUM_SYMLINK_HOPS = 40;
const CONFIG_LINE = /^\s*([^=\s][^=]*?)\s*=(.*)$/u;
const WIN32_EXTENDED_DRIVE = /^\\\\\?\\[A-Za-z]:\\/u;
const IGNORED_SCAN_DIRS = new Set(['.git', 'node_modules']);

export interface CheckedPythonEnvironment {
  readonly executable: string;
  readonly files: readonly string[];
  /** Relative folder inside the checkout (e.g. `.venv/`) when an in-project venv is used. */
  readonly projectEnvironment?: string;
}

export interface ResolvePythonOptions {
  readonly allowFlagHint?: boolean;
  /** Built-in Python runs pytest. A custom Python command may run a different module. */
  readonly requiresPytest?: boolean;
  readonly cwd?: string;
  readonly head?: string;
  readonly toolName?: 'python' | 'python3';
  /** Allow an in-project venv ignored by a working-tree `.gitignore` (used only by `verify check`). */
  readonly allowWorkingTreeIgnore?: boolean;
}

function missingPython(platform: string = process.platform, allowFlagHint = true): never {
  const create = platform === 'win32' ? 'python -m venv .venv' : 'python3 -m venv .venv';
  const flag = allowFlagHint ? ', or pass --python' : '';
  throw new CliRefusal(
    'missing_python',
    `Activate a trusted Python virtual environment with pytest (or create an ignored one in this checkout with "${create}"${flag}).`,
  );
}

function stripExtended(location: string): string {
  if (location.startsWith('\\\\?\\UNC\\')) return `\\\\${location.slice(8)}`;
  if (WIN32_EXTENDED_DRIVE.test(location)) return location.slice(4);
  return location;
}

function normalizePath(location: string, platform: string): string {
  const normalized = stripExtended(location);
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

function isWithinOrEqual(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === '' || !(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel));
}

function checkHopsOutsideRoot(
  realRoot: string,
  targetPath: string,
  platform: string,
  onInside: () => never = () => missingPython(platform),
  depth = 0,
): void {
  if (depth >= MAXIMUM_SYMLINK_HOPS) onInside();
  const normalizedRoot = normalizePath(realRoot, platform);
  const resolved = resolve(targetPath);
  if (isWithinOrEqual(normalizedRoot, normalizePath(resolved, platform))) onInside();
  const { root: fsRoot } = parse(resolved);
  const parts = resolved.slice(fsRoot.length).split(sep).filter(Boolean);
  let prefix = fsRoot;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const parent = prefix;
    const part = parts[index]!;
    prefix = join(parent, part);
    if (isWithinOrEqual(normalizedRoot, normalizePath(prefix, platform))) onInside();
    const physical = join(realpathSync.native(parent), part);
    if (isWithinOrEqual(normalizedRoot, normalizePath(physical, platform))) onInside();
    const status = lstatSync(physical);
    if (status.isSymbolicLink()) {
      const next = resolve(dirname(physical), readlinkSync(physical));
      checkHopsOutsideRoot(realRoot, next, platform, onInside, depth + 1);
      let hopTarget = next;
      for (let hop = depth + 1; hop < MAXIMUM_SYMLINK_HOPS; hop += 1) {
        if (isWithinOrEqual(normalizedRoot, normalizePath(hopTarget, platform))) onInside();
        const hopStat = lstatSync(hopTarget);
        if (!hopStat.isSymbolicLink()) break;
        const hopNext = resolve(realpathSync.native(dirname(hopTarget)), readlinkSync(hopTarget));
        checkHopsOutsideRoot(realRoot, hopNext, platform, onInside, hop + 1);
        hopTarget = hopNext;
      }
    }
    const realPrefix = realpathSync.native(prefix);
    if (isWithinOrEqual(normalizedRoot, normalizePath(realPrefix, platform))) onInside();
  }
  if (parts.length > 0) {
    const finalPhysical = join(realpathSync.native(dirname(resolved)), parts.at(-1)!);
    if (isWithinOrEqual(normalizedRoot, normalizePath(finalPhysical, platform))) onInside();
  }
}

function checkSymlinkHops(
  root: string,
  program: string,
  platform: string,
  allowFlagHint = true,
): void {
  const realRoot = realpathSync.native(root);
  const fail = (): never => missingPython(platform, allowFlagHint);
  let current = program;
  for (let hop = 0; hop < MAXIMUM_SYMLINK_HOPS; hop += 1) {
    checkHopsOutsideRoot(realRoot, current, platform, fail);
    const status = lstatSync(current);
    if (!status.isSymbolicLink()) return;
    const parent = realpathSync.native(dirname(current));
    checkProvenance(root, [
      { role: 'adapter', location: dirname(current) },
      { role: 'adapter', location: parent },
    ]);
    current = resolve(parent, readlinkSync(current));
  }
  fail();
}

function findPyvenvConfig(program: string): string | null {
  const binFolder = dirname(program);
  const parentFolder = dirname(binFolder);
  const folders = parentFolder === binFolder ? [binFolder] : [binFolder, parentFolder];
  for (const folder of folders) {
    const candidate = join(folder, 'pyvenv.cfg');
    try {
      lstatSync(candidate);
      return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw error;
    }
  }
  return null;
}

function readBoundedRegularFile(
  path: string,
  maximumBytes: number,
  onInvalid: () => never = () => missingPython(),
): Buffer {
  if (!lstatSync(path).isFile()) onInvalid();
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || stats.size > maximumBytes) onInvalid();
    const bytes = Buffer.alloc(maximumBytes + 1);
    let length = 0;
    for (;;) {
      const read = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > maximumBytes) onInvalid();
    }
    return bytes.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
}

function parsePyvenvHome(
  text: string,
  onInvalid: () => never = () => missingPython(),
): string | null {
  const seen = new Set<string>();
  let home: string | null = null;
  for (const line of text.split(/\r\n|\n|\r/u)) {
    const match = CONFIG_LINE.exec(line);
    if (!match) continue;
    const key = match[1]!.trim().toLowerCase();
    if (seen.has(key)) onInvalid();
    seen.add(key);
    if (key !== 'home') continue;
    const value = match[2]!.trim();
    if (value.length === 0 || !isAbsolute(value)) onInvalid();
    home = value;
  }
  return home;
}

function checkPyvenvConfig(
  root: string,
  configPath: string,
  requireHome: boolean,
  platform: string,
  allowFlagHint: boolean,
): void {
  const fail = (): never => missingPython(platform, allowFlagHint);
  const bytes = readBoundedRegularFile(configPath, MAXIMUM_PYVENV_BYTES, fail);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  // Check the regular config file itself (not its parent folder, which may validly contain a sibling checkout).
  checkProvenance(root, [{ role: 'adapter', location: configPath }]);
  const home = parsePyvenvHome(text, fail);
  if (home === null) {
    if (requireHome) fail();
    return;
  }
  if (!statSync(home).isDirectory()) fail();
  checkHopsOutsideRoot(realpathSync.native(root), home, platform, fail);
  checkProvenance(root, [{ role: 'adapter', location: home }]);
}

function runGitQuery(candidate: GitRepository, args: readonly string[]): string | null {
  try {
    const raw = execFileSync(
      candidate.git,
      ['-C', candidate.repository, '-c', 'core.fsmonitor=false', ...args],
      {
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      },
    );
    return typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    return null;
  }
}

function isStrictlyInsideRoot(root: string, target: string, platform: string): boolean {
  const realRoot = realpathSync.native(root);
  const normRoot = normalizePath(realRoot, platform);
  const normLexRoot = normalizePath(resolve(root), platform);
  const normLex = normalizePath(resolve(target), platform);
  if (normLex !== normRoot && isWithinOrEqual(normRoot, normLex)) return true;
  if (normLex !== normLexRoot && isWithinOrEqual(normLexRoot, normLex)) return true;
  try {
    const normReal = normalizePath(realpathSync.native(target), platform);
    return normReal !== normRoot && isWithinOrEqual(normRoot, normReal);
  } catch {
    return false;
  }
}

function projectRelPath(realRoot: string, target: string, platform: string): string | null {
  const cleanRoot = stripExtended(realRoot);
  const cleanTarget = stripExtended(target);
  const normRoot = normalizePath(cleanRoot, platform);
  const normTarget = normalizePath(cleanTarget, platform);
  if (!isWithinOrEqual(normRoot, normTarget)) return null;
  const rel = relative(cleanRoot, cleanTarget);
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

function projectVenvRelPath(
  root: string,
  realRoot: string,
  venvPath: string,
  platform: string,
): string | null {
  const resolved = resolve(venvPath);
  const direct =
    projectRelPath(realRoot, resolved, platform) ??
    projectRelPath(resolve(root), resolved, platform);
  if (direct !== null) return direct;
  const leafStat = lstatSync(resolved, { throwIfNoEntry: false });
  if (!leafStat || leafStat.isSymbolicLink() || !leafStat.isDirectory()) return null;
  let realVenv: string;
  try {
    realVenv = realpathSync.native(resolved);
  } catch {
    return null;
  }
  const rel = projectRelPath(realRoot, realVenv, platform);
  if (rel === null) return null;
  let ancestor = resolved;
  for (let i = 0; i < rel.split('/').length; i += 1) {
    const stat = lstatSync(ancestor, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null;
    ancestor = dirname(ancestor);
  }
  try {
    return normalizePath(realpathSync.native(ancestor), platform) ===
      normalizePath(realRoot, platform)
      ? rel
      : null;
  } catch {
    return null;
  }
}

function isTrackedPath(candidate: GitRepository, relPath: string, head?: string): boolean {
  const cached = runGitQuery(candidate, ['ls-files', '--cached', '--', relPath]);
  if (cached === null || cached.trim().length > 0) return true;
  const commit = head ?? runGitQuery(candidate, ['rev-parse', '--verify', 'HEAD'])?.trim();
  if (commit) {
    const inTree = runGitQuery(candidate, ['ls-tree', '-r', '--name-only', commit, '--', relPath]);
    if (inTree === null || inTree.trim().length > 0) return true;
  }
  return false;
}

function isCommittedAndClean(candidate: GitRepository, relFile: string, head?: string): boolean {
  const commit = head ?? runGitQuery(candidate, ['rev-parse', '--verify', 'HEAD'])?.trim();
  if (!commit) return false;
  const inTree = runGitQuery(candidate, ['ls-tree', '-r', '--name-only', commit, '--', relFile]);
  if (inTree === null || inTree.trim().length === 0) return false;
  const dirty = runGitQuery(candidate, ['diff', '--name-only', commit, '--', relFile]);
  if (dirty === null || dirty.trim().length > 0) return false;
  const staged = runGitQuery(candidate, ['diff', '--cached', '--name-only', commit, '--', relFile]);
  return staged !== null && staged.trim().length === 0;
}

type ProjectIgnoreCheck =
  | { readonly state: 'ignored' }
  | { readonly state: 'uncommitted'; readonly source: string }
  | { readonly state: 'unignored' };

function projectIgnoreState(
  candidate: GitRepository,
  relFolder: string,
  head?: string,
  allowWorkingTreeIgnore = false,
): ProjectIgnoreCheck {
  // Ask Git with personal global excludes disabled; check `${relFolder}/` so directory rules match.
  const check = runGitQuery(candidate, [
    '-c',
    'core.excludesFile=',
    '-c',
    'core.quotePath=false',
    'check-ignore',
    '--verbose',
    '--non-matching',
    '--',
    `${relFolder}/`,
  ]);
  if (check === null) return { state: 'unignored' };
  const line = check.split(/\r?\n/u).find((entry) => entry.length > 0) ?? '';
  const match = /^(.+?):\d+:(.*)\t/u.exec(line);
  if (!match) return { state: 'unignored' };
  const [, source, pattern] = match;
  if (!source || isAbsolute(source)) return { state: 'unignored' };
  const normalizedSource = source.replaceAll('\\', '/');
  if (posix.basename(normalizedSource) !== '.gitignore') return { state: 'unignored' };
  if (
    normalizedSource === `${relFolder}/.gitignore` ||
    normalizedSource.startsWith(`${relFolder}/`)
  ) {
    return { state: 'unignored' };
  }
  if (pattern!.startsWith('!')) return { state: 'unignored' };
  // The .gitignore rule must belong to the committed project, never only an uncommitted edit
  // (except in working-tree `verify check`, which runs before setup's `.gitignore` edit is committed).
  if (!allowWorkingTreeIgnore && !isCommittedAndClean(candidate, normalizedSource, head)) {
    return { state: 'uncommitted', source: normalizedSource };
  }
  const others = runGitQuery(candidate, [
    '-c',
    'core.excludesFile=',
    'ls-files',
    '-z',
    '--others',
    '--directory',
    '--exclude-per-directory=.gitignore',
    '--',
    relFolder,
  ]);
  return others !== null && others.length === 0 ? { state: 'ignored' } : { state: 'unignored' };
}

function validateProjectVenv(
  candidate: GitRepository,
  venvPath: string,
  platform: string,
  head?: string,
  toolName: 'python' | 'python3' = 'python',
  allowWorkingTreeIgnore = false,
): CheckedPythonEnvironment {
  const root = candidate.repository;
  const realRoot = realpathSync.native(root);
  const resolved = resolve(venvPath);
  const relFolder = projectVenvRelPath(root, realRoot, resolved, platform);
  if (relFolder === null || relFolder === '.git' || relFolder.startsWith('.git/')) {
    throw new CliRefusal(
      'python_env_invalid',
      'The Python virtual environment path inside the checkout is not a valid project folder. Recreate it as an ignored folder (such as ".venv/") or activate an external virtual environment.',
    );
  }

  // Every directory component from checkout root to venv folder must be a real non-symlink dir.
  const segments = relFolder.split('/');
  let cursor = realRoot;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new CliRefusal(
        'python_env_invalid',
        `The Python virtual environment in "${relFolder}/" is not a regular directory inside the checkout. Recreate it as an ignored folder (such as ".venv/") or activate an external virtual environment.`,
      );
    }
  }
  let realResolved: string;
  try {
    realResolved = realpathSync.native(resolved);
  } catch {
    throw new CliRefusal(
      'python_env_invalid',
      `The Python virtual environment in "${relFolder}/" resolves outside its checkout path. Recreate it or activate an external virtual environment.`,
    );
  }
  if (
    normalizePath(realpathSync.native(cursor), platform) !== normalizePath(cursor, platform) ||
    normalizePath(realResolved, platform) !== normalizePath(cursor, platform)
  ) {
    throw new CliRefusal(
      'python_env_invalid',
      `The Python virtual environment in "${relFolder}/" resolves outside its checkout path. Recreate it or activate an external virtual environment.`,
    );
  }

  // Term 1: Git tracks nothing in the folder (index and committed HEAD tree).
  if (isTrackedPath(candidate, relFolder, head)) {
    throw new CliRefusal(
      'python_env_tracked',
      `The Python virtual environment in "${relFolder}/" contains files tracked by Git, which Temrax refuses. Remove it from Git and ignore "${relFolder}/" in .gitignore, or activate an external virtual environment.`,
    );
  }

  // Term 2: A committed project .gitignore ignores the folder (not personal excludes or self-ignore).
  const ignoreState = projectIgnoreState(candidate, relFolder, head, allowWorkingTreeIgnore);
  if (ignoreState.state === 'uncommitted') {
    throw new CliRefusal(
      'python_env_unignored',
      `The Python virtual environment in "${relFolder}/" is ignored by "${ignoreState.source}", which has uncommitted changes (for example from setup). Commit "${ignoreState.source}" first, or activate an external virtual environment.`,
    );
  }
  if (ignoreState.state !== 'ignored') {
    throw new CliRefusal(
      'python_env_unignored',
      `The Python virtual environment in "${relFolder}/" is not ignored by a committed .gitignore in the project. Add "${relFolder}/" to .gitignore and commit it, or activate an external virtual environment.`,
    );
  }

  // Term 3: Regular non-symlink pyvenv.cfg whose `home` lies strictly outside the checkout.
  const configPath = join(cursor, 'pyvenv.cfg');
  function invalidCfg(): never {
    throw new CliRefusal(
      'python_env_invalid',
      `The Python virtual environment in "${relFolder}/" has no valid pyvenv.cfg. Recreate it with "${platform === 'win32' ? 'python -m venv' : 'python3 -m venv'} ${relFolder}" or activate an external virtual environment.`,
    );
  }
  function unsafeHome(): never {
    throw new CliRefusal(
      'python_env_unsafe_home',
      `The Python virtual environment in "${relFolder}/" points its pyvenv.cfg home inside the checkout, which Temrax refuses. Recreate it from an external Python interpreter or activate an external virtual environment.`,
    );
  }
  let text: string;
  try {
    const bytes = readBoundedRegularFile(configPath, MAXIMUM_PYVENV_BYTES, invalidCfg);
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    return invalidCfg();
  }
  const home = parsePyvenvHome(text, invalidCfg);
  if (home === null) return invalidCfg();
  try {
    checkHopsOutsideRoot(realRoot, home, platform, unsafeHome);
    const realHome = realpathSync.native(home);
    if (isWithinOrEqual(normalizePath(realRoot, platform), normalizePath(realHome, platform))) {
      unsafeHome();
    }
    if (!statSync(realHome).isDirectory()) invalidCfg();
    checkProvenance(root, [{ role: 'adapter', location: home }]);
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return invalidCfg();
    return unsafeHome();
  }

  // Interpreter executable inside the validated venv.
  const binDir = join(cursor, platform === 'win32' ? 'Scripts' : 'bin');
  const binStat = lstatSync(binDir, { throwIfNoEntry: false });
  if (!binStat || binStat.isSymbolicLink() || !binStat.isDirectory()) return invalidCfg();
  // Python can consult a configuration beside the executable before the one we bound.
  if (lstatSync(join(binDir, 'pyvenv.cfg'), { throwIfNoEntry: false })) {
    throw new CliRefusal(
      'python_env_unsafe_home',
      `The Python environment in "${relFolder}/" has a second pyvenv.cfg beside the interpreter. Recreate the environment with a single configuration at its root or activate an external environment.`,
    );
  }
  const names =
    platform === 'win32'
      ? [...new Set([`${toolName}.exe`, 'python.exe', 'python3.exe'])]
      : [...new Set([toolName, 'python', 'python3'])];
  let executable: string | null = null;
  for (const name of names) {
    const candidateExe = join(binDir, name);
    const exeStat = lstatSync(candidateExe, { throwIfNoEntry: false });
    if (exeStat && (exeStat.isFile() || exeStat.isSymbolicLink())) {
      executable = candidateExe;
      break;
    }
  }
  if (executable === null) return invalidCfg();
  if (platform !== 'win32') {
    try {
      accessSync(executable, constants.X_OK);
    } catch {
      return invalidCfg();
    }
  }

  const exeStat = lstatSync(executable);
  if (exeStat.isSymbolicLink()) {
    const normBin = normalizePath(binDir, platform);
    let current = executable;
    let resolvedOutside = false;
    for (let hop = 0; hop < MAXIMUM_SYMLINK_HOPS; hop += 1) {
      const status = lstatSync(current, { throwIfNoEntry: false });
      if (!status) return invalidCfg();
      const inBin = isWithinOrEqual(normBin, normalizePath(resolve(current), platform));
      if (!inBin) {
        try {
          checkHopsOutsideRoot(realRoot, current, platform, unsafeHome);
        } catch (error) {
          if (error instanceof CliRefusal) throw error;
          return unsafeHome();
        }
      }
      if (!status.isSymbolicLink()) {
        if (!status.isFile()) return invalidCfg();
        if (inBin) return unsafeHome();
        if (platform !== 'win32') {
          try {
            accessSync(current, constants.X_OK);
          } catch {
            return invalidCfg();
          }
        }
        try {
          checkProvenance(root, [{ role: 'adapter', location: current }]);
        } catch {
          return unsafeHome();
        }
        resolvedOutside = true;
        break;
      }
      const parent = realpathSync.native(dirname(current));
      if (!inBin) {
        try {
          checkProvenance(root, [
            { role: 'adapter', location: dirname(current) },
            { role: 'adapter', location: parent },
          ]);
        } catch {
          return unsafeHome();
        }
      }
      current = resolve(parent, readlinkSync(current));
    }
    if (!resolvedOutside) return invalidCfg();
  } else if (!exeStat.isFile()) {
    return invalidCfg();
  }

  return {
    executable,
    files: [configPath],
    projectEnvironment: `${relFolder}/`,
  };
}

function discoverProjectVenvs(searchRoot: string): readonly string[] {
  let entries;
  try {
    entries = readdirSync(searchRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (IGNORED_SCAN_DIRS.has(entry.name) || entry.isSymbolicLink() || !entry.isDirectory()) {
      continue;
    }
    const dir = join(searchRoot, entry.name);
    if (lstatSync(join(dir, 'pyvenv.cfg'), { throwIfNoEntry: false }) !== undefined) {
      found.push(dir);
    }
  }
  return found.sort();
}

/** Try the other spelling only when the requested entry is absent. Never skip a failed check. */
function activeInterpreter(
  folder: string,
  platform: string,
  allowFlagHint: boolean,
  toolName: 'python' | 'python3' = 'python',
): string {
  if (!isAbsolute(folder)) missingPython(platform, allowFlagHint);
  const program = (name: string) =>
    platform === 'win32' ? join(folder, 'Scripts', name + '.exe') : join(folder, 'bin', name);
  const preferred = program(toolName);
  try {
    if (lstatSync(preferred, { throwIfNoEntry: false })) return preferred;
  } catch {
    missingPython(platform, allowFlagHint);
  }
  return program(toolName === 'python3' ? 'python' : 'python3');
}

export function runsPytest(args: readonly string[] = []): boolean {
  // Only interpreter options select a module. A script can take its own -m argument.
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-m') return args[i + 1] === 'pytest';
    if (arg.startsWith('-m')) return arg === '-mpytest';
    if (!arg.startsWith('-') || arg === '-' || arg === '--' || arg.startsWith('-c')) return false;
    if (arg === '-X' || arg === '-W' || arg === '--check-hash-based-pycs') i++;
  }
  return false;
}

export function usesConda({
  TEMRAX_PYTHON,
  VIRTUAL_ENV,
  CONDA_PREFIX,
}: Readonly<Record<string, string | undefined>>): boolean {
  return Boolean(CONDA_PREFIX && !VIRTUAL_ENV && !TEMRAX_PYTHON);
}

function resolveCondaPython(
  root: string,
  prefix: string,
  platform: string,
  { toolName = 'python', requiresPytest = true }: ResolvePythonOptions,
): CheckedPythonEnvironment {
  const refusal = new CliRefusal(
    'missing_python',
    'Activate a trusted Conda environment with Python in a folder you own outside this checkout.',
  );
  if (!isAbsolute(prefix)) throw refusal;
  let owner: CondaOwnership;
  try {
    checkProvenance(root, [{ role: 'adapter', location: prefix }]);
    owner = ownsCondaFolder(prefix);
  } catch {
    throw refusal;
  }
  if (owner === 'timeout') {
    throw new CliRefusal(
      'missing_python',
      'Temrax could not determine in time who owns the Conda folder. Run the command again.',
    );
  }
  if (owner === 'unavailable') {
    throw new CliRefusal(
      'missing_python',
      'Temrax could not determine who owns the Conda folder because Windows did not report the folder owner.',
    );
  }
  if (!owner) throw refusal;
  let checked: CheckedPythonEnvironment;
  try {
    const binary = condaProgram(prefix, platform, toolName);
    if (!binary) throw refusal;
    checked = binary.versionLink
      ? checkedPathPython(root, binary.program, platform)
      : checkedPythonEnvironment(root, binary.program, platform, false);
  } catch {
    // A refused activation must not fall through to another interpreter or disclose host paths.
    throw refusal;
  }
  if (requiresPytest) requireCondaPytest(prefix, checked.executable, platform);
  return checked;
}

/**
 * Resolves the Python environment for `candidate`: external `TEMRAX_PYTHON`, external `VIRTUAL_ENV`,
 * a validated in-project environment (active or sole), then an external `CONDA_PREFIX`.
 */
export function resolveOptionalPythonEnvironment(
  candidate: GitRepository,
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  options: ResolvePythonOptions = {},
): CheckedPythonEnvironment | null {
  const {
    allowFlagHint = true,
    cwd = '.',
    head,
    toolName = 'python',
    allowWorkingTreeIgnore = false,
  } = options;
  const root = candidate.repository;
  const { TEMRAX_PYTHON, VIRTUAL_ENV, CONDA_PREFIX } = environment;

  if (TEMRAX_PYTHON) {
    return checkedPythonEnvironment(root, TEMRAX_PYTHON, platform, allowFlagHint);
  }

  if (VIRTUAL_ENV) {
    if (isAbsolute(VIRTUAL_ENV) && isStrictlyInsideRoot(root, VIRTUAL_ENV, platform)) {
      return validateProjectVenv(
        candidate,
        VIRTUAL_ENV,
        platform,
        head,
        toolName,
        allowWorkingTreeIgnore,
      );
    }
    const program = activeInterpreter(VIRTUAL_ENV, platform, allowFlagHint, toolName);
    return checkedPythonEnvironment(root, program, platform, allowFlagHint);
  }

  const searchDirs = [root];
  if (cwd !== '.') {
    let cursor = root;
    for (const part of cwd.split('/').filter(Boolean)) {
      cursor = join(cursor, part);
      searchDirs.push(cursor);
    }
  }
  const discovered = [...new Set(searchDirs.flatMap((dir) => discoverProjectVenvs(dir)))].sort();
  if (discovered.length === 1) {
    return validateProjectVenv(
      candidate,
      discovered[0]!,
      platform,
      head,
      toolName,
      allowWorkingTreeIgnore,
    );
  }
  if (discovered.length > 1) {
    const realRoot = realpathSync.native(root);
    const labels = discovered
      .map((dir) => `${projectVenvRelPath(root, realRoot, dir, platform) ?? dir}/`)
      .join(', ');
    throw new CliRefusal(
      'python_env_ambiguous',
      `More than one Python virtual environment exists in this checkout (${labels}). Activate the one to use with VIRTUAL_ENV, then run Temrax again.`,
    );
  }

  if (CONDA_PREFIX)
    return resolveCondaPython(root, CONDA_PREFIX, platform, {
      toolName,
      requiresPytest:
        environment['CONDA_DEFAULT_ENV'] === 'base' || (options.requiresPytest ?? true),
    });

  return null;
}

/** Whether `candidate` is a linked Git worktree (distinct from the repository's main checkout). */
export function isLinkedWorktree(
  candidate: GitRepository,
  platform: string = process.platform,
): boolean {
  const out = runGitQuery(candidate, [
    'rev-parse',
    '--path-format=absolute',
    '--git-dir',
    '--git-common-dir',
  ]);
  const [gitDir, commonDir, extra] = out?.replace(/\r?\n$/u, '').split(/\r?\n/u) ?? [];
  if (
    !gitDir ||
    !commonDir ||
    extra !== undefined ||
    !isAbsolute(gitDir) ||
    !isAbsolute(commonDir)
  ) {
    throw new CliRefusal(
      'missing_python',
      'Git could not determine whether this checkout is a linked worktree. Check git rev-parse --git-common-dir or activate a trusted Python virtual environment.',
    );
  }
  return normalizePath(resolve(gitDir), platform) !== normalizePath(resolve(commonDir), platform);
}

/**
 * Resolves the Python environment for `candidate`: external `TEMRAX_PYTHON`, external `VIRTUAL_ENV`,
 * a validated in-project environment (active or sole), then an external `CONDA_PREFIX`.
 */
export function resolvePythonEnvironment(
  candidate: GitRepository,
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  options: ResolvePythonOptions = {},
): CheckedPythonEnvironment {
  const resolved = resolveOptionalPythonEnvironment(candidate, environment, platform, options);
  if (resolved !== null) return resolved;
  missingPython(platform, options.allowFlagHint ?? true);
}

/**
 * Resolves an external interpreter without a Git repository handle.
 * Prefer `resolvePythonEnvironment` wherever a `GitRepository` is available so validated
 * in-project virtual environments work too.
 */
export function environmentPython(
  root: string,
  environment: Readonly<Record<string, string | undefined>>,
  platform: string,
  allowFlagHint = true,
): CheckedPythonEnvironment {
  const { TEMRAX_PYTHON, VIRTUAL_ENV, CONDA_PREFIX } = environment;
  if (!TEMRAX_PYTHON && !VIRTUAL_ENV && CONDA_PREFIX)
    return resolveCondaPython(root, CONDA_PREFIX, platform, {});
  const program =
    TEMRAX_PYTHON || (VIRTUAL_ENV && activeInterpreter(VIRTUAL_ENV, platform, allowFlagHint));
  return checkedPythonEnvironment(root, program, platform, allowFlagHint);
}

/**
 * Verifies that `program` is a trusted Python interpreter outside candidate checkout `root`,
 * accepting regular executables and PEP 405 linked virtual environments, and returns the
 * interpreter path together with any auxiliary regular files (`pyvenv.cfg`) to bind in the profile.
 */
export function checkedPythonEnvironment(
  root: string,
  program: string | undefined,
  platform: string,
  allowFlagHint = true,
): CheckedPythonEnvironment {
  if (!root || !isAbsolute(root) || !program || !isAbsolute(program))
    missingPython(platform, allowFlagHint);
  try {
    lstatSync(root);
    const status = lstatSync(program);
    const isRegular = status.isFile();
    const isSymlink = status.isSymbolicLink();
    if (!isRegular && !isSymlink) missingPython(platform, allowFlagHint);
    if (platform !== 'win32') accessSync(program, constants.X_OK);
    checkHopsOutsideRoot(realpathSync.native(root), program, platform, () =>
      missingPython(platform, allowFlagHint),
    );
    checkProvenance(root, [
      { role: 'adapter', location: dirname(program) },
      { role: 'adapter', location: program },
    ]);
    if (isRegular) {
      const configPath = findPyvenvConfig(program);
      if (configPath === null) return { executable: program, files: [] };
      checkPyvenvConfig(root, configPath, false, platform, allowFlagHint);
      return { executable: program, files: [configPath] };
    }
    checkSymlinkHops(root, program, platform, allowFlagHint);
    const real = realpathSync.native(program);
    if (!lstatSync(real).isFile()) missingPython(platform, allowFlagHint);
    if (platform !== 'win32') accessSync(real, constants.X_OK);
    const configPath = findPyvenvConfig(program);
    if (configPath === null) missingPython(platform, allowFlagHint);
    checkPyvenvConfig(root, configPath, true, platform, allowFlagHint);
    return { executable: program, files: [configPath] };
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    // Do not disclose local paths.
    missingPython(platform, allowFlagHint);
  }
}

/**
 * Validates a Python interpreter found on `PATH` in a confirmed main checkout. System interpreters
 * on POSIX may be symlinks without a `pyvenv.cfg`; whenever an adjacent `pyvenv.cfg` exists, it is
 * validated strictly and bound into the profile.
 */
export function checkedPathPython(
  root: string,
  program: string,
  platform: string,
): CheckedPythonEnvironment {
  if (!root || !isAbsolute(root) || !program || !isAbsolute(program))
    missingPython(platform, false);
  try {
    lstatSync(root);
    const status = lstatSync(program);
    const isRegular = status.isFile();
    const isSymlink = status.isSymbolicLink();
    if (!isRegular && !isSymlink) missingPython(platform, false);
    if (platform !== 'win32') accessSync(program, constants.X_OK);
    checkHopsOutsideRoot(realpathSync.native(root), program, platform, () =>
      missingPython(platform, false),
    );
    checkProvenance(root, [
      { role: 'adapter', location: dirname(program) },
      { role: 'adapter', location: program },
    ]);
    if (isSymlink) {
      checkSymlinkHops(root, program, platform, false);
      const real = realpathSync.native(program);
      if (!lstatSync(real).isFile()) missingPython(platform, false);
      if (platform !== 'win32') accessSync(real, constants.X_OK);
    }
    const configPath = findPyvenvConfig(program);
    if (configPath === null) return { executable: program, files: [] };
    checkPyvenvConfig(root, configPath, isSymlink, platform, false);
    return { executable: program, files: [configPath] };
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    missingPython(platform, false);
  }
}
