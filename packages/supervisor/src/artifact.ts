// The supervisor's native helper as one versioned artifact per user and platform variant. A
// version is built once into the user's helper store and never rewritten in place; each job
// records the version it started with, and every later answer about that job runs exactly that
// version. Process instances, containment, job state and the first cause stay per job (record 0007
// decisions 3 and 4): the store holds executables, references and failed builds, nothing else.
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { once, removeEntry } from '@temrax/core';
import {
  callCause,
  classifyHelper,
  firstCause,
  HelperFailure,
  recordFirstCause,
} from './helper.ts';

/** The environment variable that places the helper store; without it, `~/.temrax/helpers`. */
export const HELPER_STORE_VARIABLE = 'TEMRAX_HELPER_STORE';

/** One published version of the helper. */
export interface HelperArtifact {
  /** The executable inside the version folder. */
  readonly path: string;
  /** SHA-256 of the executable, as recorded when it was published. */
  readonly sha256: string;
  /** The version key: the digest of the platform variant, source, compiler identity and flags. */
  readonly key: string;
}

/** The platform's part of provisioning: what makes a version, and how it is built and checked. */
export interface HelperBuilder {
  /** Platform and architecture, as the store's folder names it: `win32-x64-python`, `linux-arm64`… */
  readonly variant: string;
  /** The executable's file name in a version folder. */
  readonly executable: string;
  /** Source, compiler identity and flags of a build, as text; throws when the compiler is unknown. */
  identity(): string;
  /** Creates a missing folder (and its missing parents) so that only the user may write it. */
  createFolder(folder: string): void;
  /** Makes the user the owner of a folder this process has just created inside the store. */
  ownFolder(folder: string): void;
  /** Refuses a folder that is redirected or that another user owns or may write. */
  checkFolder(folder: string): void;
  /** `checkFolder` for several existing folders at one moment, where that starts fewer processes. */
  checkFolders?(folders: readonly string[]): void;
  /** Builds into the empty folder `temporary` and returns the built file; throws `HelperFailure`. */
  build(temporary: string): string;
  /** Runs the built file once without effect; throws `HelperFailure` when it does not answer. */
  verify(file: string): void;
  /**
   * For a helper of several files, the names a version holds besides its digest record: the
   * folder must hold exactly these, and the version's digest is that of their manifest. Without
   * it, a version's digest is its executable's.
   */
  readonly files?: readonly string[];
  /**
   * The helper comes ready from the installation and is only copied and checked here. A check that
   * fails is then not kept in the store: something outside may have refused it for the moment (a
   * rule of the company, a scanner), and the next start of Temrax tries again.
   */
  readonly prebuilt?: boolean;
  /**
   * The version digests the installed release authorises; a version with any other digest never
   * runs, a job's recorded one included. Without it, every version this store published may run.
   */
  readonly authorised?: readonly string[];
}

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

const KEY_FORMAT = 'temrax-helper/1';
const versionName = /^[0-9a-f]{64}$/;
/** A build folder is `build-` and the six characters `mkdtemp` adds. */
const BUILD_PREFIX = 'build-';
const BUILD_FOLDER = /^build-[A-Za-z0-9]{6}$/;
const SUM = 'sha256';
const REFERENCES = 'refs';
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const absent = (error: unknown) => code(error) === 'ENOENT';

/** The digest of a helper of several files: SHA-256 over its `<name> <sha256>` lines, by name. */
export function manifestDigest(files: readonly { name: string; sha256: string }[]): string {
  const lines = files.map((file) => file.name + ' ' + file.sha256 + '\n');
  return digest(lines.sort().join(''));
}

/**
 * The digest of the version in `version` as its files are now: its executable's SHA-256, or for a
 * helper of several files the digest of their manifest, the folder holding exactly those files
 * besides its digest record (regular files only). Throws when the folder holds anything else.
 */
export function contentDigest(builder: HelperBuilder, version: string): string {
  const file = (name: string) => {
    const path = join(version, name);
    if (!lstatSync(path).isFile()) throw new Error('not-a-file');
    return readFileSync(path);
  };
  if (builder.files === undefined) return digest(file(builder.executable));
  const names = readdirSync(version)
    .filter((name) => name !== SUM)
    .sort();
  if (names.join('\n') !== [...builder.files].sort().join('\n')) throw new Error('other-files');
  return manifestDigest(names.map((name) => ({ name, sha256: digest(file(name)) })));
}

/**
 * The helper store of this user: the absolute folder `TEMRAX_HELPER_STORE` names, or
 * `.temrax/helpers` in the home folder. A value that is not an absolute, normalized path refuses.
 */
export function helperStore(): string {
  const configured = process.env[HELPER_STORE_VARIABLE];
  // The home folder under its own path name, so the store's folders pass the redirection check.
  if (configured === undefined) return join(realpathSync.native(homedir()), '.temrax', 'helpers');
  if (
    !configured.isWellFormed() ||
    configured.includes('\0') ||
    !isAbsolute(configured) ||
    resolve(configured) !== configured
  )
    throw new Error('invalid-helper-store');
  return configured;
}

// A folder of the store, created private when missing, and checked like a job directory.
function storeFolder(path: string, builder: HelperBuilder): string {
  builder.createFolder(path);
  return checkedFolder(path, builder);
}

// Identical file bytes say nothing about a change of folder ownership or write access.
function checkedFolder(path: string, builder: HelperBuilder): string {
  builder.checkFolder(path);
  return path;
}

// Existing folders of the store that are asked about at one moment.
function checkedFolders(folders: readonly string[], builder: HelperBuilder): void {
  if (builder.checkFolders) builder.checkFolders(folders);
  else for (const folder of folders) checkedFolder(folder, builder);
}

function isFolder(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The store folder of `builder`'s platform variant, checked. */
export function variantFolder(builder: HelperBuilder): string {
  const store = storeFolder(helperStore(), builder);
  return storeFolder(join(store, builder.variant), builder);
}

/** The version key of `builder`'s current source and compiler on this platform variant. */
export function versionKey(builder: HelperBuilder): string {
  return digest(JSON.stringify([KEY_FORMAT, builder.variant, builder.identity()]));
}

/**
 * Whether the version folder holds exactly this content. A command reads the many files of the
 * Windows helper once for each version, also when it was provisioned first and is used afterwards.
 */
function holdsContent(version: string, sha256: string, builder: HelperBuilder): boolean {
  const read = () => contentDigest(builder, version);
  const isExpected = (found: string) => found === sha256;
  const key = ['helper version', version, sha256, builder.files];
  return isExpected(builder.files ? once('lasting', key, read, isExpected) : read());
}

// The published version in `folder`, read exactly; `undefined` when there is none. A folder that
// exists but is not a complete version (a link, a missing or changed file) refuses: it is never
// run and never rebuilt in place.
function readVersion(
  folder: string,
  key: string,
  builder: HelperBuilder,
): HelperArtifact | undefined {
  try {
    if (!lstatSync(folder).isDirectory()) throw new Error('invalid-helper-artifact');
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
  try {
    const file = join(folder, builder.executable);
    const sum = join(folder, SUM);
    if (!lstatSync(file).isFile() || !lstatSync(sum).isFile()) throw new Error('not-a-file');
    const recorded = readFileSync(sum, 'utf8');
    if (!versionName.test(recorded) || !holdsContent(folder, recorded, builder))
      throw new Error('changed');
    return { path: file, sha256: recorded, key };
  } catch {
    throw new Error('invalid-helper-artifact');
  }
}

/**
 * The current version of the helper for this user and platform variant: the published one, or a
 * new one built into a temporary folder, run once, and published by renaming that folder to its
 * key. Of concurrent provisions one rename wins and every caller gets that version. A failed build
 * is recorded beside the versions and answers every later provision of that key; it is never
 * rebuilt behind the caller's back. A prebuilt helper keeps no such record: its failed check answers
 * the later provisions of this process only.
 */
export function provisionHelper(
  builder: HelperBuilder,
  host: PublishHost = publishHost,
): HelperArtifact {
  try {
    return provisionChecked(builder, host);
  } catch (error) {
    throw provisionRefusal(error);
  }
}

/**
 * A refusal while provisioning or registering a version, before any reservation exists, as a
 * helper failure of the call `provision`: the job it served is proven not started. A helper
 * failure stays as it is; any other refusal keeps its message as the cause's detail.
 */
export function provisionRefusal(error: unknown): HelperFailure {
  if (error instanceof HelperFailure) return error;
  const message = error instanceof Error ? error.message : null;
  let store: string;
  try {
    store = helperStore();
  } catch {
    store = HELPER_STORE_VARIABLE;
  }
  return classifyHelper(callCause('provision', store, {}, message), Date.now());
}

/** Where a failed build of this builder's current version is recorded. */
export function failedBuildFolder(builder: HelperBuilder): string {
  return join(variantFolder(builder), 'failed-' + versionKey(builder));
}

// The failed checks of prebuilt helpers in this process, by the place a kept failure would have.
const failedHere = new Map<string, HelperFailure>();

/** What changes when another folder stands at this name or when its access changes. */
function folderState(path: string): string {
  const { dev, ino, ctimeNs } = lstatSync(path, { bigint: true });
  return [dev, ino, ctimeNs].join(':');
}

// Where the platform asks about several folders at once and the current version stands, its folder
// is checked together with the store's. Everything else creates and checks them one by one.
function checkedStanding(builder: HelperBuilder) {
  if (builder.checkFolders === undefined) return undefined;
  const store = helperStore();
  const variant = join(store, builder.variant);
  const version = join(variant, versionKey(builder));
  if (!isFolder(version)) return undefined;
  const state = folderState(version);
  builder.checkFolders([store, variant, version]);
  return { variant, isUnchanged: () => folderState(version) === state };
}

/**
 * The current version where its folder stands and the installed release names its one digest:
 * chosen, not checked. Whoever uses it registers and checks it first (`useArtifact`), as each run
 * does. `undefined` when provisioning has to decide.
 */
export function standingHelper(builder: HelperBuilder): HelperArtifact | undefined {
  const [sha256, another] = builder.authorised ?? [];
  if (sha256 === undefined || another !== undefined) return undefined;
  const key = versionKey(builder);
  const variant = join(helperStore(), builder.variant);
  if (failedHere.has(join(variant, 'failed-' + key)) || !isFolder(join(variant, key)))
    return undefined;
  return { path: join(variant, key, builder.executable), sha256, key };
}

function provisionChecked(builder: HelperBuilder, host: PublishHost): HelperArtifact {
  const standing = checkedStanding(builder);
  const variant = standing?.variant ?? variantFolder(builder);
  const key = versionKey(builder);
  const version = join(variant, key);
  const failed = join(variant, 'failed-' + key);
  if (builder.prebuilt) {
    // One try for each start of Temrax: a failure of this process answers its later provisions.
    const earlier = failedHere.get(failed);
    if (earlier !== undefined) throw earlier;
    // What an earlier version of Temrax kept there holds nobody back any more.
    removeQuietly(failed);
  } else if (exists(failed)) {
    // A recorded failed build answers first, even beside a version a concurrent build published.
    const record = firstCause(failed);
    throw record === undefined ? new Error('helper-build-failed') : new HelperFailure(record);
  }
  let found = readVersion(version, key, builder);
  // The folders and the whole content of a standing version were read for this very answer, unless
  // another process put a folder there in between.
  if (found && standing?.isUnchanged() && builder.authorised?.includes(found.sha256)) return found;
  if (found === undefined && restoreRetired(variant, key))
    found = readVersion(version, key, builder);
  if (found !== undefined) return { ...found, path: checkedHelper(found, builder) };
  const temporary = mkdtempSync(join(variant, BUILD_PREFIX));
  let outcome: PublishOutcome;
  try {
    // The build folder becomes the version folder: the user owns it, as the store's check requires.
    builder.ownFolder(temporary);
    const file = builder.build(temporary);
    writeFileSync(join(temporary, SUM), contentDigest(builder, temporary), {
      flag: 'wx',
      mode: 0o600,
    });
    builder.verify(file);
    outcome = publishVersion(temporary, version, host);
  } catch (error) {
    if (error instanceof HelperFailure && !builder.prebuilt)
      recordFailedBuild(temporary, failed, error);
    else removeQuietly(temporary);
    if (error instanceof HelperFailure && builder.prebuilt) failedHere.set(failed, error);
    throw error;
  }
  const published = outcome === 'published';
  if (!published) removeQuietly(temporary);
  // A rename refused while no version exists published nothing (no build failed; nothing recorded).
  const artifact =
    readVersion(version, key, builder) ?? unpublished(outcome === 'held' ? variant : null);
  checkedHelper(artifact, builder);
  // A new version makes older ones removable once no live job references them.
  if (published)
    try {
      pruneHelpers(variant, key, builder);
    } catch {
      // Pruning keeps what it cannot decide; the new version stands.
    }
  return artifact;
}

// The refusal of a provision that published nothing, as the cause's detail begins.
const PUBLISH_FAILED = 'helper-publish-failed';

/**
 * The detail of a refusal after a rename that Windows kept refusing: the cause, the folder and
 * what a person can do, in one line that begins with the refusal's own word.
 */
export const heldDetail = (refusal: string, folder: string) =>
  `${refusal}: another program, probably a virus scanner, holds the new files in ${folder}; start again`;

const unpublished = (heldIn: string | null): never => {
  throw new Error(heldIn === null ? PUBLISH_FAILED : heldDetail(PUBLISH_FAILED, heldIn));
};

/** What publishing a version asks of the host; a test plants a refused rename and a clock here. */
export interface PublishHost {
  readonly platform: NodeJS.Platform;
  /** Renames a folder as `renameSync` does. */
  rename(from: string, to: string): void;
  /** Removes a reference entry; defaults to recursive filesystem removal. */
  remove?(path: string): void;
  /** Blocks this thread for the given milliseconds. */
  pause(milliseconds: number): void;
  /** Milliseconds of a clock that only moves forward. */
  now(): number;
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** The host itself: the real rename, a blocking pause and a clock that only moves forward. */
export const publishHost: PublishHost = {
  platform: process.platform,
  rename: renameSync,
  pause: (milliseconds) => void Atomics.wait(sleeper, 0, 0, milliseconds),
  now: () => performance.now(),
};

/** How long a publish waits on Windows for another program to let go of the new files. */
export const PUBLISH_WAIT_MS = 5000;
/** The pause between two renames while it waits. */
export const PUBLISH_PAUSE_MS = 100;

// `published`: this build is the version. `taken`: the name was refused, and what stands there
// now (another provision's version, or nothing) is the answer. `held`: Windows refused the rename
// for the whole wait while no version stood there.
export type PublishOutcome = 'published' | 'taken' | 'held';

// Windows refuses to rename a folder while any program has one of its files open, and a virus
// scanner opens every new program for a moment. The refusal looks like the one for a name another
// provision took, so each round first looks for that version; only on Windows, and only while
// there is none, the rename is tried again. A job's reservation is put in place the same way.
export function publishVersion(
  temporary: string,
  version: string,
  host: PublishHost,
  waitMs: number = PUBLISH_WAIT_MS,
): PublishOutcome {
  const waiting = host.platform === 'win32';
  const refusals = waiting ? ['EPERM', 'EACCES', 'EBUSY'] : ['EPERM', 'EACCES'];
  const giveUpAt = host.now() + Math.min(PUBLISH_WAIT_MS, Math.max(0, waitMs));
  for (;;) {
    try {
      host.rename(temporary, version);
      return 'published';
    } catch (error) {
      const refusal = code(error) ?? '';
      // Another provision published this version first; its version is the answer.
      if (refusal === 'EEXIST' || refusal === 'ENOTEMPTY') return 'taken';
      if (!refusals.includes(refusal)) throw error;
    }
    if (!waiting || exists(version)) return 'taken';
    const remaining = giveUpAt - host.now();
    if (remaining <= 0) return 'held';
    host.pause(Math.min(PUBLISH_PAUSE_MS, Math.ceil(remaining)));
    if (exists(version)) return 'taken';
    // Looked at after every pause, however long it really took: no rename follows the limit.
    if (host.now() >= giveUpAt) return 'held';
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (absent(error)) return false;
    throw error;
  }
}

function removeQuietly(path: string): void {
  try {
    removeEntry(path, { recursive: true });
  } catch {
    // What cannot be removed stays; it is never run.
  }
}

// The failed build's folder becomes the record of that failure (first failure wins).
function recordFailedBuild(temporary: string, failed: string, failure: HelperFailure): void {
  recordFirstCause(temporary, failure.record);
  try {
    renameSync(temporary, failed);
  } catch {
    removeQuietly(temporary);
  }
}

// A version a pruning moved aside and has not removed yet is put back rather than rebuilt.
function restoreRetired(variant: string, key: string): boolean {
  for (const name of readdirSync(variant)) {
    if (!name.startsWith('retired-' + key + '-')) continue;
    try {
      renameSync(join(variant, name), join(variant, key));
      return true;
    } catch {
      // Another provision restored it, or the pruning removed it.
    }
  }
  return false;
}

/** The artifact record a job keeps in its generation folder: the version it started with. */
export interface ArtifactRecord {
  readonly path: string;
  readonly sha256: string;
}

const ARTIFACT_RECORD = 'artifact';
const MAX_RECORD_BYTES = 64 * 1024;

/** Writes the artifact record into a staged generation folder, before it is published. */
export function writeArtifactRecord(folder: string, artifact: HelperArtifact): void {
  writeFileSync(
    join(folder, ARTIFACT_RECORD),
    JSON.stringify({ path: artifact.path, sha256: artifact.sha256 }),
    { flag: 'wx', flush: true, mode: 0o600 },
  );
}

/**
 * The artifact record of the generation in `folder`, read exactly; `undefined` when the generation
 * has none (it started before artifacts were recorded). A record of another form throws.
 */
export function readArtifactRecord(folder: string): ArtifactRecord | undefined {
  const file = join(folder, ARTIFACT_RECORD);
  let bytes: Buffer;
  try {
    if (!lstatSync(file).isFile()) throw new Error('record-unreadable');
    bytes = readFileSync(file);
  } catch (error) {
    if (absent(error)) return undefined;
    throw new Error('record-unreadable');
  }
  let value: unknown;
  try {
    if (bytes.length > MAX_RECORD_BYTES) throw new Error('too-large');
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('record-unreadable');
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, 'path') ||
    !Object.hasOwn(value, 'sha256')
  )
    throw new Error('record-unreadable');
  const { path, sha256 } = value as Record<string, unknown>;
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    typeof sha256 !== 'string' ||
    !versionName.test(sha256)
  )
    throw new Error('record-unreadable');
  return { path, sha256 };
}

/**
 * The recorded artifact, checked: its file still has the recorded digest. A changed or missing
 * file throws `artifact-unavailable`; it is never replaced by another version.
 */
export function recordedArtifact(record: ArtifactRecord): string {
  try {
    if (!lstatSync(record.path).isFile() || digest(readFileSync(record.path)) !== record.sha256)
      throw new Error('changed');
  } catch {
    throw new Error('artifact-unavailable');
  }
  return record.path;
}

/**
 * The one check before any run of a helper version, wherever it came from (provisioning, a job's
 * record, a probe that holds it): the path is a version folder's executable of `builder`'s variant
 * (`<variant>/<key>/<executable>`, normalized); the variant and version folders pass the store's
 * ownership and redirection check (once per process); the version is complete, its `sha256` file
 * naming the expected digest, which the installed release authorises where the builder names the
 * authorised digests; and its content has that digest (every file of a helper of several files, and
 * nothing else beside them, read once in a command). Returns the path to run. A path of another form, an
 * unauthorised or incomplete version, a changed, missing or added file throws
 * `artifact-unavailable`; a folder the check refuses throws its refusal. Nothing is run and nothing
 * is replaced.
 */
export function checkedHelper(artifact: ArtifactRecord, builder: HelperBuilder): string {
  checkVersionFolders(artifact, [], builder);
  checkVersionContent(artifact, builder);
  return artifact.path;
}

// The first half of the check: the form of the path, the authorised digest and the folders, with
// `more` folders of the store that are asked about at the same moment.
function checkVersionFolders(
  artifact: ArtifactRecord,
  more: readonly string[],
  builder: HelperBuilder,
): void {
  const { path, sha256 } = artifact;
  const version = dirname(path);
  const variant = dirname(version);
  if (
    basename(path) !== builder.executable ||
    !versionName.test(basename(version)) ||
    basename(variant) !== builder.variant ||
    !isAbsolute(path) ||
    resolve(path) !== path ||
    !versionName.test(sha256) ||
    (builder.authorised !== undefined && !builder.authorised.includes(sha256))
  )
    throw new Error('artifact-unavailable');
  try {
    checkedFolders([dirname(variant), variant, version, ...more], builder);
  } catch (error) {
    // A refusal of the store's check keeps its cause; a folder that is gone or unreadable is a
    // version that is not available.
    if (error instanceof HelperFailure) throw error;
    throw new Error('artifact-unavailable');
  }
}

// The second half: the version is complete and every byte of it is the expected one.
function checkVersionContent({ path, sha256 }: ArtifactRecord, builder: HelperBuilder): void {
  const version = dirname(path);
  try {
    const sum = join(version, SUM);
    if (!lstatSync(sum).isFile() || readFileSync(sum, 'utf8') !== sha256)
      throw new Error('incomplete');
    if (!holdsContent(version, sha256, builder)) throw new Error('changed');
  } catch {
    throw new Error('artifact-unavailable');
  }
}

/**
 * The executable of a job's recorded version, through the one check before any run.
 * If the recorded path or its enclosing store folder is genuinely absent (`ENOENT`), an
 * independently verified, authorised copy of the exact same version key and manifest digest in
 * the current helper store may answer in its place. An existing tampered version, unexpected file,
 * symlink/reparse point, folder policy failure, unauthorised digest or different digest never
 * falls back.
 */
export function recordedHelper(record: ArtifactRecord, builder: HelperBuilder): string {
  const { path, sha256 } = record;
  const version = dirname(path);
  const key = basename(version);
  const variant = dirname(version);
  const store = dirname(variant);
  if (
    basename(path) !== builder.executable ||
    !versionName.test(key) ||
    basename(variant) !== builder.variant ||
    !isAbsolute(path) ||
    resolve(path) !== path ||
    !versionName.test(sha256) ||
    (builder.authorised !== undefined && !builder.authorised.includes(sha256))
  )
    throw new Error('artifact-unavailable');

  let pathAbsent = false;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('artifact-unavailable');
  } catch (error) {
    if (code(error) === 'ENOENT') pathAbsent = true;
    else throw new Error('artifact-unavailable');
  }
  if (!pathAbsent) return checkedHelper(record, builder);

  const chain = [store, variant, version] as const;
  const existingFolders: string[] = [];
  let missingAncestor = false;
  for (const folder of chain) {
    try {
      const stat = lstatSync(folder);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('artifact-unavailable');
      existingFolders.push(folder);
    } catch (error) {
      if (code(error) === 'ENOENT') {
        missingAncestor = true;
        break;
      }
      throw new Error('artifact-unavailable');
    }
  }

  if (existingFolders.length === 0) {
    // When the recorded store folder itself is gone, validate the existing ancestor prefix so a
    // missing store beneath a junction, symlink, short-name path, non-directory, or non-local
    // Windows path never falls back. Single-user ACL checks start at `store` itself (the ACL
    // boundary created below shared parents such as `%TEMP%`, `~/.temrax`, or `/tmp`, matching
    // `checkedHelper` and `disposable.ts`); no bytes from the missing path are ever read or run,
    // and the replacement in `currentStore` always undergoes full `checkedHelper` verification.
    let cursor = dirname(store);
    let ancestor: string;
    for (;;) {
      try {
        const stat = lstatSync(cursor);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('artifact-unavailable');
        ancestor = cursor;
        break;
      } catch (error) {
        if (code(error) !== 'ENOENT') throw new Error('artifact-unavailable');
        const parent = dirname(cursor);
        if (parent === cursor) throw new Error('artifact-unavailable');
        cursor = parent;
      }
    }
    try {
      const real = realpathSync.native(ancestor);
      const canonical =
        process.platform === 'win32'
          ? /^[A-Za-z]:\\/u.test(ancestor) && real.toLowerCase() === ancestor.toLowerCase()
          : real === ancestor;
      if (!canonical) throw new Error('artifact-unavailable');
      for (let current = ancestor; ;) {
        const stat = lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('artifact-unavailable');
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
    } catch {
      throw new Error('artifact-unavailable');
    }
  }

  try {
    if (existingFolders.length > 0) checkedFolders(existingFolders, builder);
  } catch (error) {
    if (error instanceof HelperFailure) throw error;
    throw new Error('artifact-unavailable');
  }

  let remainingFiles: string[] = [];
  if (!missingAncestor) {
    // Only the executable is absent inside an existing owned version folder: refuse fallback if
    // any remaining entry is unexpected, a link, or a mismatched digest record.
    try {
      const allowed = new Set([...(builder.files ?? [builder.executable]), SUM]);
      const entries = readdirSync(version);
      for (const name of entries) {
        if (!allowed.has(name)) throw new Error('unexpected');
        const st = lstatSync(join(version, name));
        if (st.isSymbolicLink() || !st.isFile()) throw new Error('not-a-file');
      }
      if (entries.includes(SUM) && readFileSync(join(version, SUM), 'utf8') !== sha256)
        throw new Error('changed');
      remainingFiles = entries.filter((name) => name !== SUM);
    } catch {
      throw new Error('artifact-unavailable');
    }
  }

  let currentStore: string;
  try {
    currentStore = helperStore();
  } catch {
    throw new Error('artifact-unavailable');
  }
  const replacement = join(currentStore, builder.variant, key, builder.executable);
  const samePath =
    process.platform === 'win32'
      ? replacement.toLowerCase() === path.toLowerCase()
      : replacement === path;
  if (samePath) throw new Error('artifact-unavailable');
  const verified = checkedHelper({ path: replacement, sha256 }, builder);
  if (remainingFiles.length > 0) {
    // Every surviving sibling file in the original version folder must still match the verified
    // copy byte for byte; never fall back when any file in the recorded version was modified.
    const verifiedVersion = dirname(verified);
    try {
      for (const name of remainingFiles) {
        if (
          digest(readFileSync(join(version, name))) !==
          digest(readFileSync(join(verifiedVersion, name)))
        )
          throw new Error('changed');
      }
    } catch {
      throw new Error('artifact-unavailable');
    }
  }
  return verified;
}

const referenceOf = (artifact: HelperArtifact, token: string) =>
  join(dirname(dirname(artifact.path)), REFERENCES, token);

/**
 * Registers the job that will reserve the generation folder `job` as a user of `artifact` (a
 * reference beside the versions, named by the job's token) and checks the version as before a run:
 * the folders before the reference is written into them, the content after it, when a pruning can
 * no longer take the version away. Called before the reservation; pruning never removes a version a
 * live job references. A start that does not reserve removes its reference with `releaseArtifact`.
 */
export function useArtifact(
  artifact: HelperArtifact,
  job: string,
  token: string,
  builder: HelperBuilder,
): void {
  // Called before the reservation: every refusal here proves the job not started.
  const file = referenceOf(artifact, token);
  const references = dirname(file);
  try {
    if (!isFolder(references)) {
      // Nothing is created below a folder that has not passed, and creating takes its time.
      checkVersionFolders(artifact, [], builder);
      storeFolder(references, builder);
    }
    checkVersionFolders(artifact, [references], builder);
    writeFileSync(file, JSON.stringify({ key: artifact.key, job }), {
      flag: 'wx',
      flush: true,
      mode: 0o600,
    });
  } catch (error) {
    throw provisionRefusal(error);
  }
  try {
    checkVersionContent(artifact, builder);
  } catch (error) {
    releaseArtifact(artifact, token);
    throw provisionRefusal(error);
  }
}

/** Removes the reference of a start that did not reserve its generation, retrying transient Windows holds. */
export function releaseArtifact(
  artifact: HelperArtifact,
  token: string,
  host: PublishHost = publishHost,
): void {
  const file = referenceOf(artifact, token);
  const remove = host.remove ?? ((path: string) => removeEntry(path, { recursive: true }));
  const waiting = host.platform === 'win32';
  const refusals = ['EPERM', 'EACCES', 'EBUSY'];
  let giveUpAt: number | undefined;
  for (;;) {
    try {
      remove(file);
      return;
    } catch (error) {
      if (!waiting || !refusals.includes(code(error) ?? '')) return;
    }
    giveUpAt ??= host.now() + PUBLISH_WAIT_MS;
    const remaining = giveUpAt - host.now();
    if (remaining <= 0) return;
    host.pause(Math.min(PUBLISH_PAUSE_MS, Math.ceil(remaining)));
  }
}

const tokenName = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

// Whether the job a reference names can no longer need its version: its job directory is gone, or
// the next generation there is a published reservation of another job (a real folder whose
// `request` record names another token, in the form either platform writes). The next start's
// check of the previous job and every inspection of the latest job run the recorded version, a
// confirmed end included. Anything else, a file, a link or an empty folder under that name, a
// generation not yet reserved and anything unreadable, counts as live.
function referenceEnded(token: string, job: string): boolean {
  const generation = /^generation-([1-9][0-9]{0,15})$/.exec(basename(job))?.[1];
  if (generation === undefined) return false;
  const directory = dirname(job);
  try {
    if (!lstatSync(directory).isDirectory()) return false;
  } catch (error) {
    return absent(error);
  }
  const current = reservedToken(job);
  if (current !== undefined && current !== token) return true;
  const next = reservedToken(join(directory, 'generation-' + (Number(generation) + 1)));
  return next !== undefined && next !== token;
}

// The token of the published reservation in `folder`, read exactly from its `request` record
// (Windows: five lines, request ID and token first; Linux: a JSON object with `id` and `token`);
// `undefined` for anything else.
function reservedToken(folder: string): string | undefined {
  try {
    if (!lstatSync(folder).isDirectory()) return undefined;
    const file = join(folder, 'request');
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.size > MAX_RECORD_BYTES) return undefined;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
    let id: unknown;
    let token: unknown;
    if (text.startsWith('{')) {
      const value: unknown = JSON.parse(text);
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
      ({ id, token } = value as Record<string, unknown>);
    } else {
      const lines = text.split('\n');
      if (lines.length !== 5) return undefined;
      [id, token] = lines;
    }
    return typeof id === 'string' &&
      tokenName.test(id) &&
      typeof token === 'string' &&
      tokenName.test(token)
      ? token
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the references of a variant say: the keys live jobs use, or `null` when one is unreadable
 * or their folder fails the store's check.
 */
function liveKeys(
  variant: string,
  removeEnded: boolean,
  builder: HelperBuilder,
): Set<string> | null {
  const references = join(variant, REFERENCES);
  let names: string[];
  try {
    if (!exists(references)) return new Set();
    checkedFolder(references, builder);
    names = readdirSync(references);
  } catch {
    return null;
  }
  const keys = new Set<string>();
  for (const name of names) {
    const file = join(references, name);
    let value: unknown;
    try {
      if (!tokenName.test(name) || !lstatSync(file).isFile()) return null;
      value = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
    const record = value as { key?: unknown; job?: unknown };
    if (
      typeof value !== 'object' ||
      value === null ||
      Object.keys(value).length !== 2 ||
      typeof record.key !== 'string' ||
      !versionName.test(record.key) ||
      typeof record.job !== 'string' ||
      !isAbsolute(record.job)
    )
      return null;
    if (referenceEnded(name, record.job)) {
      if (removeEnded) removeQuietly(file);
    } else keys.add(record.key);
  }
  return keys;
}

/** How old a version must be before a pruning may remove it: a week. */
export const PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Removes the versions of a platform variant other than `current` that no live job references and
 * that were published at least `minimumAgeMs` ago, and the references of ended jobs. (The age
 * keeps two installed Temrax versions from removing each other's helper at every build.) A version
 * is first moved aside, then the references are read again: a job that registered meanwhile keeps
 * it (it is put back). An unreadable reference keeps every version.
 *
 * The age is a whole number of milliseconds: the clock (`now`, injectable for tests) and the
 * folder's modification time are both cut to whole milliseconds, and an age below zero (a time
 * ahead of the clock) reads as zero. With a minimum age of 0 every version no live job references
 * is therefore prunable at once; a positive minimum age still keeps a version younger than it.
 */
export function pruneHelpers(
  variant: string,
  current: string,
  builder: HelperBuilder,
  minimumAgeMs: number = PRUNE_AGE_MS,
  now: number = Date.now(),
): string[] {
  const removed: string[] = [];
  const before = liveKeys(variant, true, builder);
  if (before === null) return removed;
  const young = (name: string) => {
    try {
      const modified = Math.floor(lstatSync(join(variant, name)).mtimeMs);
      return Math.max(0, now - modified) < minimumAgeMs;
    } catch {
      return true;
    }
  };
  // Only a folder is a build's own: a file or a link of that name is not Temrax's and stays.
  const folder = (name: string) => {
    try {
      return lstatSync(join(variant, name)).isDirectory();
    } catch {
      return false;
    }
  };
  for (const name of readdirSync(variant)) {
    // A build folder that could not be removed while another program held its files: never a
    // version and never run. A young one may be a build that is still going on.
    if (BUILD_FOLDER.test(name)) {
      if (!young(name) && folder(name)) removeQuietly(join(variant, name));
      continue;
    }
    const retiredKey = /^retired-([0-9a-f]{64})-/.exec(name)?.[1];
    const key = versionName.test(name) ? name : retiredKey;
    if (key === undefined || key === current || before.has(key) || young(name)) continue;
    const aside = retiredKey === undefined ? join(variant, `retired-${key}-${randomUUID()}`) : null;
    if (aside !== null)
      try {
        renameSync(join(variant, name), aside);
      } catch {
        continue;
      }
    const after = liveKeys(variant, false, builder);
    if (after === null || after.has(key)) {
      if (aside !== null)
        try {
          renameSync(aside, join(variant, name));
        } catch {
          // A provision restored or rebuilt it; the aside copy stays until a later pruning.
        }
      continue;
    }
    removeQuietly(aside ?? join(variant, name));
    removed.push(key);
  }
  return removed;
}
