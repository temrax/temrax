// Where observation lives on disk: below the namespace the configuration declares (record 0013
// decision 3), one folder per stream (REQ-OBS-012). Every level is checked against the operating
// system's real path, so a link or junction can never lead a write out of the namespace.
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  observationNamespace,
  type ObservationNamespace,
  type ObservationSettings,
} from '@temrax/core/observation';
import { teamAccount, type ObservationStream } from '@temrax/schema/observer-event';

export class ObservationPathError extends Error {
  readonly code: 'not_absolute' | 'not_a_directory' | 'link_in_namespace' | 'missing';

  constructor(code: ObservationPathError['code']) {
    super(code);
    this.name = 'ObservationPathError';
    this.code = code;
  }
}

export interface StreamLayout {
  readonly namespace: ObservationNamespace;
  readonly stream: ObservationStream;
  /** The repository for Git refs when journal files and reports live elsewhere. */
  readonly repository?: string;
  /** The observation root as the operating system resolves it. */
  readonly root: string;
  /** Folder levels of the namespace below the root, for example `.temrax`, `observation`. */
  readonly namespaceLevels: readonly string[];
  /** Folder levels of the stream below the root. */
  readonly streamLevels: readonly string[];
  /** The journal ref of the `git-ref` destination. */
  readonly ref: string;
  readonly privateAccount?: string;
}

const levels = (fileRoot: string) => fileRoot.split('/').filter((level) => level !== '');
const foldCase = process.platform === 'win32' || process.platform === 'darwin';
const same = (left: string, right: string) =>
  foldCase ? left.toLowerCase() === right.toLowerCase() : left === right;

/** The stream's places for a repository root; the root must exist. */
export function streamLayout(
  root: string,
  settings: Pick<ObservationSettings, 'namespace'> & { readonly privateAccount?: string },
  stream: ObservationStream,
): StreamLayout {
  if (typeof root !== 'string' || !isAbsolute(root)) throw new ObservationPathError('not_absolute');
  const namespace = observationNamespace(settings);
  const location = namespace.streams[stream];
  if (!location) throw new TypeError('Unknown observation stream');
  const { privateAccount } = settings;
  if (privateAccount !== undefined && !teamAccount(privateAccount))
    throw new TypeError('Invalid team account');
  const scope =
    privateAccount === undefined ? [] : ['private', 'person-' + privateAccount.toLowerCase()];
  return {
    ...(privateAccount === undefined ? {} : { privateAccount }),
    namespace,
    stream,
    root: realpathSync.native(root),
    namespaceLevels: levels(namespace.fileRoot),
    streamLevels: [...levels(location.fileRoot), ...scope],
    ref: location.refPrefix + [...scope, 'journal'].join('/'),
  };
}

function checkLevel(path: string): 'directory' | 'missing' {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return 'missing';
  if (stat.isSymbolicLink()) throw new ObservationPathError('link_in_namespace');
  if (!stat.isDirectory()) throw new ObservationPathError('not_a_directory');
  if (!same(realpathSync.native(path), path)) throw new ObservationPathError('link_in_namespace');
  return 'directory';
}

/**
 * Returns the folder below the root, checking every level and creating missing ones when asked.
 * A namespace folder this call creates gets a `.gitignore` that ignores everything in it, so
 * observation files never enter a commit by accident.
 */
export function namespaceFolder(
  layout: StreamLayout,
  below: readonly string[],
  create: boolean,
): string {
  let path = layout.root;
  for (const [index, level] of below.entries()) {
    path = join(path, level);
    if (checkLevel(path) === 'directory') continue;
    if (!create) throw new ObservationPathError('missing');
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    checkLevel(path);
    if (index === layout.namespaceLevels.length - 1) ignoreAll(path);
  }
  return path;
}

/** Writes the namespace's `.gitignore` if it is missing. */
export function ignoreAll(namespacePath: string): void {
  try {
    writeFileSync(join(namespacePath, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

export const hookLevels = (layout: StreamLayout) => [...layout.streamLevels, 'hooks'];
export const inboxLevels = (layout: StreamLayout) => [...layout.streamLevels, 'inbox'];
