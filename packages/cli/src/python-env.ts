// Trust checks for a Python interpreter outside the candidate checkout: regular files and
// PEP 405 linked virtual environments (`pyvenv.cfg`) whose interpreter, symlink chain,
// configuration and base home all resolve outside the checkout.
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { checkProvenance } from '@temrax/verify';
import { CliRefusal } from './outcome.ts';

const MAXIMUM_PYVENV_BYTES = 64 * 1024;
const MAXIMUM_SYMLINK_HOPS = 40;
const CONFIG_LINE = /^\s*([^=\s][^=]*?)\s*=(.*)$/u;
const WIN32_EXTENDED_DRIVE = /^\\\\\?\\[A-Za-z]:\\/u;

export interface CheckedPythonEnvironment {
  readonly executable: string;
  readonly files: readonly string[];
}

function missingPython(): never {
  throw new CliRefusal(
    'missing_python',
    'Activate a trusted external Python virtual environment (made with python3 -m venv) with pytest, outside the checkout, or pass --python.',
  );
}

function normalizePath(location: string, platform: string): string {
  let normalized = location;
  if (normalized.startsWith('\\\\?\\UNC\\')) normalized = `\\\\${normalized.slice(8)}`;
  else if (WIN32_EXTENDED_DRIVE.test(normalized)) normalized = normalized.slice(4);
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

function isWithinOrEqual(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === '' || !(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel));
}

function checkHopsOutsideRoot(realRoot: string, targetPath: string, platform: string): void {
  const normalizedRoot = normalizePath(realRoot, platform);
  const resolved = resolve(targetPath);
  if (isWithinOrEqual(normalizedRoot, normalizePath(resolved, platform))) missingPython();
  const { root: fsRoot } = parse(resolved);
  const parts = resolved.slice(fsRoot.length).split(sep).filter(Boolean);
  let prefix = fsRoot;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const parent = prefix;
    const part = parts[index]!;
    prefix = join(parent, part);
    if (isWithinOrEqual(normalizedRoot, normalizePath(prefix, platform))) missingPython();
    lstatSync(prefix);
    const physical = join(realpathSync.native(parent), part);
    if (isWithinOrEqual(normalizedRoot, normalizePath(physical, platform))) missingPython();
    const realPrefix = realpathSync.native(prefix);
    if (isWithinOrEqual(normalizedRoot, normalizePath(realPrefix, platform))) missingPython();
  }
  if (parts.length > 0) {
    const finalPhysical = join(realpathSync.native(dirname(resolved)), parts.at(-1)!);
    if (isWithinOrEqual(normalizedRoot, normalizePath(finalPhysical, platform))) missingPython();
  }
}

function checkSymlinkHops(root: string, program: string, platform: string): void {
  const realRoot = realpathSync.native(root);
  let current = program;
  for (let hop = 0; hop < MAXIMUM_SYMLINK_HOPS; hop += 1) {
    checkHopsOutsideRoot(realRoot, current, platform);
    const status = lstatSync(current);
    if (!status.isSymbolicLink()) return;
    const parent = realpathSync.native(dirname(current));
    checkProvenance(root, [
      { role: 'adapter', location: dirname(current) },
      { role: 'adapter', location: parent },
    ]);
    current = resolve(parent, readlinkSync(current));
  }
  missingPython();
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

function readBoundedRegularFile(path: string, maximumBytes: number): Buffer {
  if (!lstatSync(path).isFile()) missingPython();
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || stats.size > maximumBytes) missingPython();
    const bytes = Buffer.alloc(maximumBytes + 1);
    let length = 0;
    for (;;) {
      const read = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > maximumBytes) missingPython();
    }
    return bytes.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
}

function parsePyvenvHome(text: string): string | null {
  const seen = new Set<string>();
  let home: string | null = null;
  for (const line of text.split(/\r\n|\n|\r/u)) {
    const match = CONFIG_LINE.exec(line);
    if (!match) continue;
    const key = match[1]!.trim().toLowerCase();
    if (seen.has(key)) missingPython();
    seen.add(key);
    if (key !== 'home') continue;
    const value = match[2]!.trim();
    if (value.length === 0 || !isAbsolute(value)) missingPython();
    home = value;
  }
  return home;
}

function checkPyvenvConfig(root: string, configPath: string, requireHome: boolean): void {
  const bytes = readBoundedRegularFile(configPath, MAXIMUM_PYVENV_BYTES);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  // Check the regular config file itself (not its parent folder, which may validly contain a sibling checkout).
  checkProvenance(root, [{ role: 'adapter', location: configPath }]);
  const home = parsePyvenvHome(text);
  if (home === null) {
    if (requireHome) missingPython();
    return;
  }
  if (!statSync(home).isDirectory()) missingPython();
  checkProvenance(root, [{ role: 'adapter', location: home }]);
}

/**
 * Resolves `TEMRAX_PYTHON` or an activated `VIRTUAL_ENV` and validates it as a trusted external
 * Python environment outside `root` — shared by both `temrax deliver` and `temrax verify`.
 */
export function environmentPython(
  root: string,
  environment: Readonly<Record<string, string | undefined>>,
  platform: string,
): CheckedPythonEnvironment {
  const { TEMRAX_PYTHON, VIRTUAL_ENV } = environment;
  const program =
    TEMRAX_PYTHON ??
    (VIRTUAL_ENV && join(VIRTUAL_ENV, platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'));
  return checkedPythonEnvironment(root, program, platform);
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
): CheckedPythonEnvironment {
  if (!root || !isAbsolute(root) || !program || !isAbsolute(program)) missingPython();
  try {
    lstatSync(root);
    const status = lstatSync(program);
    const isRegular = status.isFile();
    const isSymlink = status.isSymbolicLink();
    if (!isRegular && !isSymlink) missingPython();
    if (platform !== 'win32') accessSync(program, constants.X_OK);
    checkProvenance(root, [
      { role: 'adapter', location: dirname(program) },
      { role: 'adapter', location: program },
    ]);
    if (isRegular) {
      const configPath = findPyvenvConfig(program);
      if (configPath === null) return { executable: program, files: [] };
      checkPyvenvConfig(root, configPath, false);
      return { executable: program, files: [configPath] };
    }
    checkSymlinkHops(root, program, platform);
    const real = realpathSync.native(program);
    if (!lstatSync(real).isFile()) missingPython();
    if (platform !== 'win32') accessSync(real, constants.X_OK);
    const configPath = findPyvenvConfig(program);
    if (configPath === null) missingPython();
    checkPyvenvConfig(root, configPath, true);
    return { executable: program, files: [configPath] };
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    // Do not disclose local paths.
    missingPython();
  }
}
