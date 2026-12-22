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
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkProvenance } from '@temrax/verify';
import { CliRefusal } from './outcome.ts';

const MAXIMUM_PYVENV_BYTES = 64 * 1024;
const MAXIMUM_SYMLINK_HOPS = 40;
const HOME_LINE = /^\s*home\s*=(.*)$/u;
const foldsCase = process.platform === 'win32' || process.platform === 'darwin';

export interface CheckedPythonEnvironment {
  readonly executable: string;
  readonly files: readonly string[];
}

function missingPython(): never {
  throw new CliRefusal(
    'missing_python',
    'Activate a trusted external Python environment with pytest. Use an interpreter outside the checkout.',
  );
}

function canonicalLocation(path: string): string {
  const real = realpathSync.native(path);
  return foldsCase ? real.toLowerCase() : real;
}

function isWithin(location: string, folder: string): boolean {
  const between = relative(folder, location);
  return (
    between === '' || !(between === '..' || between.startsWith('..' + sep) || isAbsolute(between))
  );
}

function checkSymlinkHops(root: string, program: string): void {
  const realRoot = canonicalLocation(root);
  let current = program;
  for (let hop = 0; hop < MAXIMUM_SYMLINK_HOPS; hop += 1) {
    const status = lstatSync(current);
    if (!status.isSymbolicLink()) return;
    if (isWithin(canonicalLocation(dirname(current)), realRoot)) missingPython();
    current = resolve(dirname(current), readlinkSync(current));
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
  let home: string | null = null;
  for (const line of text.split(/\r\n|\n|\r/u)) {
    const match = HOME_LINE.exec(line);
    if (!match) continue;
    if (home !== null) missingPython();
    const value = match[1]!.trim();
    if (value.length === 0 || !isAbsolute(value)) missingPython();
    home = value;
  }
  return home;
}

function checkPyvenvConfig(root: string, configPath: string, requireHome: boolean): void {
  const bytes = readBoundedRegularFile(configPath, MAXIMUM_PYVENV_BYTES);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  checkProvenance(root, [
    { role: 'adapter', location: dirname(configPath) },
    { role: 'adapter', location: configPath },
  ]);
  const home = parsePyvenvHome(text);
  if (home === null) {
    if (requireHome) missingPython();
    return;
  }
  if (!statSync(home).isDirectory()) missingPython();
  checkProvenance(root, [{ role: 'adapter', location: home }]);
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
    checkSymlinkHops(root, program);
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
