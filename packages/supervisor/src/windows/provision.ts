// The Windows keeper as the supervisor runs it (record 0017, amendment of 2026-12-06): `keeper.py`
// on the unchanged, signed `python.exe` of the pinned CPython embeddable runtime. Both come only
// from the installed platform package `@temrax/keeper-win32-x64`, found through the module
// resolver. A version is a copy of exactly the pinned files in the user's helper store, checked
// against the pins; every call starts the store's `python.exe` with the store's `keeper.py`, so the
// verified files are the started files. Nothing is compiled here and nothing is downloaded: a
// missing runtime refuses before any reservation.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestDigest, provisionHelper, recordedHelper, standingHelper } from '../artifact.ts';
import type { ArtifactRecord, HelperArtifact, HelperBuilder } from '../artifact.ts';
import { callCause, classifyHelper } from '../helper.ts';
import {
  currentUser,
  checkOwnedFolder,
  checkOwnedFolders,
  createOwnedFolder,
  ownFolder,
  systemRoot,
} from './folders.ts';
import { KEEPER_RUNTIME, KEEPER_SCRIPT } from './runtime-pin.ts';
import { awaitsStorageReader, startStorageReader } from './storage-reader.ts';

const PLATFORM_PACKAGE = '@temrax/keeper-win32-x64';
const EXECUTABLE = 'python.exe';
/** Every file of a keeper version: the pinned runtime and the keeper script. */
const pinned = [...KEEPER_RUNTIME.files, KEEPER_SCRIPT];
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/**
 * The arguments that make `python` run the keeper beside it with the keeper's own `args`: isolated
 * mode (no `PYTHON*` variable, no script folder and no user folder on the module path), without
 * `site`, writing no bytecode.
 */
export function keeperArguments(python: string, args: readonly string[]): string[] {
  return ['-I', '-S', '-B', join(dirname(python), KEEPER_SCRIPT.name), ...args];
}

// The installed platform package's files by name. A package the resolver does not find, or one
// without its runtime, is a missing runtime; a runtime folder that holds other files than the pins
// name is a changed one. Contents are checked on the copy, which is what runs.
function platformFiles(): Map<string, string> {
  let root: string;
  try {
    root = dirname(fileURLToPath(import.meta.resolve(PLATFORM_PACKAGE + '/package.json')));
  } catch {
    throw new Error('helper-runtime-missing');
  }
  const runtime = join(root, 'runtime');
  let names: string[];
  try {
    if (!lstatSync(runtime).isDirectory()) throw new Error('not-a-folder');
    names = readdirSync(runtime).sort();
  } catch {
    throw new Error('helper-runtime-missing');
  }
  const expected = KEEPER_RUNTIME.files.map((file) => file.name).sort();
  if (names.join('\n') !== expected.join('\n')) throw new Error('helper-runtime-changed');
  const files = new Map(names.map((name) => [name, join(runtime, name)]));
  files.set(KEEPER_SCRIPT.name, join(root, KEEPER_SCRIPT.name));
  return files;
}

/**
 * A scanner can delay the first start of a new copy or scan it again on a later call.
 * Allow the same startup time for each synchronous call without retrying it.
 */
export const FIRST_START_MS = 15_000;

/** The Windows keeper: `keeper.py` and the pinned runtime, copied into the helper store. */
export const windowsBuilder: HelperBuilder = {
  variant: 'win32-x64-python',
  executable: EXECUTABLE,
  identity: () =>
    JSON.stringify(['temrax-python-keeper/1', pinned.map((file) => [file.name, file.sha256])]),
  createFolder: createOwnedFolder,
  ownFolder,
  checkFolder: checkOwnedFolder,
  checkFolders: checkOwnedFolders,
  prebuilt: true,
  files: pinned.map((file) => file.name),
  authorised: [manifestDigest(pinned)],
  build(temporary) {
    const sources = platformFiles();
    for (const file of pinned) {
      const target = join(temporary, file.name);
      copyFileSync(sources.get(file.name)!, target, constants.COPYFILE_EXCL);
      if (sha256(readFileSync(target)) !== file.sha256) throw new Error('helper-runtime-changed');
    }
    return join(temporary, EXECUTABLE);
  },
  verify(file) {
    // The copied keeper answers its `birth` verb for this process before it is published.
    const since = Date.now();
    const result = spawnSync(file, keeperArguments(file, ['birth', String(process.pid)]), {
      windowsHide: true,
      timeout: FIRST_START_MS,
      encoding: 'utf8',
    });
    if (result.error !== undefined || result.status !== 0)
      throw classifyHelper(callCause('verify', file, result), since);
    if (!/^[1-9]\d{16,17}$/.test(result.stdout))
      throw classifyHelper(callCause('verify', file, result, 'unreadable-answer'), since);
  },
};

// Existing jobs must keep using exactly the helper they recorded. Only the former complete
// manifest is allowed in that version folder. Provisioning always uses the current pins.
// A matching job record and on-disk digest alone do not authorise a third manifest.
const previousVersionFolder = '1fe429b93c7444f828b0cd72e01c9a54c46845b767c001aa27c96f091c8fe4c7';
const previousDigest = '1e4c3f2761c302b56b910b4bcd0cfe3c66b922638cac7e983744ed9003dbfad2';

export function checkedWindowsHelper(record: ArtifactRecord): string {
  if (basename(dirname(record.path)) !== previousVersionFolder)
    return recordedHelper(record, windowsBuilder);
  return recordedHelper(record, {
    ...windowsBuilder,
    files: [...pinned.map((file) => file.name), ...(KEEPER_RUNTIME.omitted ?? [])],
    authorised: [previousDigest],
  });
}

/**
 * Whether a job's artifact record names a version of the retired keeper, compiled at run time
 * (`win32-x64/<key>/keeper.exe`). Such a generation is answered by the current keeper, as one
 * without a record is: its verbs, records and job names are the current keeper's. The retired
 * executable never runs again.
 */
export function retiredKeeper(record: ArtifactRecord): boolean {
  const version = dirname(record.path);
  return (
    basename(record.path) === 'keeper.exe' &&
    /^[0-9a-f]{64}$/u.test(basename(version)) &&
    basename(dirname(version)) === 'win32-x64'
  );
}

/** The current keeper version for this user, provisioned in the helper store. */
export function provision(): HelperArtifact {
  const windows = systemRoot();
  const artifact = provisionHelper(windowsBuilder);
  startStorageReader(artifact.path, windows, currentUser(windows));
  return artifact;
}

/**
 * The version a new job will run. One that stands is only named: its registration checks it before
 * the reservation, and so does each of its runs. Without one, and while the command's folder reader
 * still has to be started from it, provisioning decides.
 */
export function chooseVersion(): HelperArtifact {
  systemRoot();
  if (awaitsStorageReader()) return provision();
  let standing: HelperArtifact | undefined;
  try {
    standing = standingHelper(windowsBuilder);
  } catch {
    // Provisioning meets the same store and gives the refusal its form.
  }
  return standing ?? provision();
}

/**
 * Checks the job directory `slot` (as before) and returns the current keeper version's
 * `python.exe` from the helper store; nothing is put into the job directory.
 */
export function prepare(slot: string): string {
  return prepareArtifact(slot).path;
}

/** As `prepare`, with the version's digest and key. */
export function prepareArtifact(slot: string): HelperArtifact {
  if (!isAbsolute(slot)) throw new Error('unsupported-windows-slot');
  checkOwnedFolder(slot);
  return provision();
}
