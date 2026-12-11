import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { posix, win32 } from 'node:path';
import { decodeJsonText, isUtcTimestamp, readSchemaVersion } from '@temrax/schema/json-text';
import type { JsonTextRefusalCode } from '@temrax/schema/json-text';
import { PROVIDER_ID } from './registry.ts';

// The personal-host mark: one host-local record by which the operator allows the subscription of
// named providers on this host. Subscription routes stay personal; a server, which carries no
// mark, and every CI run use only the API route.

// Where the mark is read from. `environment` is the process's own environment before any
// reduction: the CI predicate reads it, and on Windows it names the local application data folder.
export interface PersonalHostPlace {
  readonly platform: NodeJS.Platform;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly home: string;
}

// The record's path and the folders the CLI owns on the way to it, outermost first. Windows: the
// local, non-roaming application data folder, `Temrax\host`. Elsewhere: `~/.temrax/state/host`.
export interface PersonalHostLocation {
  readonly folders: readonly string[];
  readonly file: string;
}

export interface PersonalHostRecord {
  readonly schemaVersion: 1;
  readonly kind: typeof RECORD_KIND;
  // A digest of the host name and the user name the mark was written for.
  readonly host: string;
  // The provider ids whose subscription the operator allowed, in the registry's form.
  readonly subscription: readonly string[];
  readonly markedAt: string;
}

// The allowance only `readPersonalHost` makes. The router keeps the providers it covers itself, so
// an object of the same shape, or a changed copy, covers nothing.
export interface PersonalHostAllowance {
  readonly kind: 'personal-host-allowance';
  readonly subscription: readonly string[];
}

// Why a record at the place is not a mark.
export type PersonalHostRefusal =
  | 'place_unknown'
  | 'folder'
  | 'link'
  | 'not_file'
  | 'owner'
  | 'writable'
  | 'unreadable'
  | 'malformed'
  | 'version'
  | 'kind'
  | 'binding'
  // A folder on the way or the record itself was replaced while the record was looked up or read.
  | 'changed';

export type PersonalHostReading =
  // A CI run: no allowance, mark or not; the record is not read.
  | { readonly state: 'ci' }
  | { readonly state: 'missing'; readonly file: string }
  | {
      readonly state: 'refused';
      readonly file: string | null;
      readonly reason: PersonalHostRefusal;
    }
  | {
      readonly state: 'marked';
      readonly file: string;
      readonly record: PersonalHostRecord;
      readonly allowance: PersonalHostAllowance;
    };

export const PERSONAL_HOST_FILE = 'personal-host.json';
const RECORD_KIND = 'personal-host';
const RECORD_FIELDS = ['schemaVersion', 'kind', 'host', 'subscription', 'markedAt'];
// A record holds five short fields; anything longer is not one.
const RECORD_LIMIT = 4096;
const DIGEST = /^[0-9a-f]{64}$/u;
// The variables of a CI run: `CI` set to a value that does not switch it off, or any of the
// others present with any value.
const CI_SWITCH = 'CI';
const CI_SWITCH_OFF: readonly string[] = ['', '0', 'false'];
const CI_PRESENT: readonly string[] = [
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'BUILDKITE',
  'JENKINS_URL',
  'TF_BUILD',
];
// A folder or file another user may write: group or other write permission.
const WRITABLE_BY_OTHERS = 0o022n;

const issued = new WeakMap<object, ReadonlySet<string>>();

function issueAllowance(subscription: readonly string[]): PersonalHostAllowance {
  const allowance: PersonalHostAllowance = Object.freeze({
    kind: 'personal-host-allowance',
    subscription: Object.freeze([...subscription]),
  });
  issued.set(allowance, new Set(subscription));
  return allowance;
}

// Whether an allowance the router made covers the subscription of `provider`. Anything else,
// `null` and `undefined` included, covers nothing.
export function coversSubscription(allowance: unknown, provider: string): boolean {
  if (typeof allowance !== 'object' || allowance === null) return false;
  return issued.get(allowance)?.has(provider) === true;
}

// Every value of a variable, its name compared without case: an environment may hold one name in
// several cases, and any of them may mark a CI run.
function variableValues(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): string[] {
  return Object.keys(environment)
    .filter((key) => key.toUpperCase() === name)
    .map((key) => environment[key])
    .filter((value): value is string => typeof value === 'string');
}

// Whether the environment is that of a CI run.
export function isCiEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  if (variableValues(environment, CI_SWITCH).some((value) => !CI_SWITCH_OFF.includes(value)))
    return true;
  return CI_PRESENT.some((name) => variableValues(environment, name).length > 0);
}

// The process's own place: its platform, its environment as it got it and the user's home.
export function processPlace(): PersonalHostPlace {
  return { platform: process.platform, environment: process.env, home: homedir() };
}

// Where the mark lies, or null when the place names no absolute base folder.
export function personalHostLocation(place: PersonalHostPlace): PersonalHostLocation | null {
  const windows = place.platform === 'win32';
  const path = windows ? win32 : posix;
  const base = windows ? variableValues(place.environment, 'LOCALAPPDATA')[0] : place.home;
  if (typeof base !== 'string' || base === '' || !path.isAbsolute(base)) return null;
  const names = windows ? ['Temrax', 'host'] : ['.temrax', 'state', 'host'];
  const folders = names.map((_, index) => path.join(base, ...names.slice(0, index + 1)));
  return { folders, file: path.join(folders.at(-1)!, PERSONAL_HOST_FILE) };
}

// The binding of a mark to this host: a digest of the machine's host name and the user name, or
// null when the system names neither.
export function personalHostBinding(): string | null {
  let name: string;
  let user: string;
  try {
    name = hostname();
    user = userInfo().username;
  } catch {
    return null;
  }
  if (!name || !user) return null;
  return createHash('sha256').update(`temrax-personal-host\0${name}\0${user}`).digest('hex');
}

const isProviderList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((id) => typeof id === 'string' && PROVIDER_ID.test(id)) &&
  new Set(value).size === value.length;

// The record that marks this host for the given providers, as `temrax host mark-personal` writes
// it. A provider id outside the registry's form, a repeated id, an empty list and a host without a
// binding are refused.
export function personalHostRecord(
  subscription: readonly string[],
  markedAt: Date,
): PersonalHostRecord {
  if (!isProviderList(subscription))
    throw new TypeError('personal host: provider ids in the registry form, each once');
  const host = personalHostBinding();
  if (host === null) throw new TypeError('personal host: the host has no name or user');
  return {
    schemaVersion: 1,
    kind: RECORD_KIND,
    host,
    subscription: [...subscription],
    markedAt: markedAt.toISOString(),
  };
}

type Refused = { readonly ok: false; readonly reason: PersonalHostRefusal };
type Checked = { readonly ok: true } | Refused;
const passed: Checked = { ok: true };
const refused = (reason: PersonalHostRefusal): Refused => ({ ok: false, reason });

// An entry's identity on its volume: the same identity before and after a read is the same entry.
const identityOf = (stats: BigIntStats): string => `${stats.dev}:${stats.ino}`;

// On POSIX the entry is the user's own and no other user may write it. On Windows an access list
// is not checked: a stated limit of the mark.
function checkOwnership(stats: BigIntStats, platform: NodeJS.Platform): Checked {
  if (platform === 'win32') return passed;
  const uid = process.getuid?.();
  if (uid === undefined || stats.uid !== BigInt(uid)) return refused('owner');
  if ((stats.mode & WRITABLE_BY_OTHERS) !== 0n) return refused('writable');
  return passed;
}

type FoldersChecked = { readonly ok: true; readonly identities: string } | Refused;

// Each folder on the way to the record is a real folder, not a link; their identities, in order.
// Null when a folder does not exist.
function checkFolders(
  location: PersonalHostLocation,
  platform: NodeJS.Platform,
): FoldersChecked | null {
  const identities: string[] = [];
  for (const folder of location.folders) {
    let stats: BigIntStats;
    try {
      stats = lstatSync(folder, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      return refused('unreadable');
    }
    if (stats.isSymbolicLink()) return refused('link');
    if (!stats.isDirectory()) return refused('folder');
    const owned = checkOwnership(stats, platform);
    if (!owned.ok) return owned;
    identities.push(identityOf(stats));
  }
  return { ok: true, identities: identities.join('/') };
}

type ReadText =
  | { readonly state: 'missing' }
  | { readonly state: 'refused'; readonly reason: PersonalHostRefusal }
  | { readonly state: 'read'; readonly text: string; readonly identity: string };

// The record's text: a regular file, not a link, the same file that was opened, at most the
// record limit, in UTF-8.
function readRecordText(file: string, platform: NodeJS.Platform): ReadText {
  let entry: BigIntStats;
  try {
    entry = lstatSync(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'refused', reason: 'unreadable' };
  }
  if (entry.isSymbolicLink()) return { state: 'refused', reason: 'link' };
  if (!entry.isFile()) return { state: 'refused', reason: 'not_file' };
  const owned = checkOwnership(entry, platform);
  if (!owned.ok) return { state: 'refused', reason: owned.reason };
  if (entry.size > BigInt(RECORD_LIMIT)) return { state: 'refused', reason: 'malformed' };
  let descriptor: number;
  try {
    descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return { state: 'refused', reason: 'unreadable' };
  }
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (opened.dev !== entry.dev || opened.ino !== entry.ino || !opened.isFile())
      return { state: 'refused', reason: 'link' };
    const buffer = Buffer.alloc(RECORD_LIMIT + 1);
    let length = 0;
    for (;;) {
      const read = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > RECORD_LIMIT) return { state: 'refused', reason: 'malformed' };
    }
    try {
      return {
        state: 'read',
        text: new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)),
        identity: identityOf(opened),
      };
    } catch {
      return { state: 'refused', reason: 'malformed' };
    }
  } catch {
    return { state: 'refused', reason: 'unreadable' };
  } finally {
    closeSync(descriptor);
  }
}

class RecordRefused extends Error {
  readonly reason: PersonalHostRefusal;
  constructor(reason: PersonalHostRefusal) {
    super(reason);
    this.reason = reason;
  }
}

// The record read exactly: JSON with no duplicate key, version 1, exactly the five fields, the
// kind, a binding equal to this host's, provider ids in the registry's form, each once, and the
// time as Temrax writes it.
function parseRecord(text: string): PersonalHostRecord {
  const refuse = (code: JsonTextRefusalCode) =>
    new RecordRefused(code === 'unsupported_version' ? 'version' : 'malformed');
  readSchemaVersion(decodeJsonText(text, RECORD_LIMIT, refuse), [1], refuse);
  const value: unknown = JSON.parse(text);
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== RECORD_FIELDS.length ||
    !RECORD_FIELDS.every((field) => Object.hasOwn(value, field))
  )
    throw new RecordRefused('malformed');
  const record = value as Record<string, unknown>;
  if (record.kind !== RECORD_KIND) throw new RecordRefused('kind');
  if (typeof record.host !== 'string' || !DIGEST.test(record.host))
    throw new RecordRefused('malformed');
  if (!isProviderList(record.subscription)) throw new RecordRefused('malformed');
  const { markedAt } = record;
  if (
    typeof markedAt !== 'string' ||
    !isUtcTimestamp(markedAt) ||
    new Date(Date.parse(markedAt)).toISOString() !== markedAt
  )
    throw new RecordRefused('malformed');
  if (record.host !== personalHostBinding()) throw new RecordRefused('binding');
  return {
    schemaVersion: 1,
    kind: RECORD_KIND,
    host: record.host,
    subscription: [...record.subscription],
    markedAt,
  };
}

// Whether the folders and the record are still the entries that were checked and read: a folder
// replaced by a link, or by another folder, while the record was looked up or read is caught here.
function unchangedSince(
  location: PersonalHostLocation,
  platform: NodeJS.Platform,
  folders: string,
  record: string,
): boolean {
  const again = checkFolders(location, platform);
  if (again === null || !again.ok || again.identities !== folders) return false;
  try {
    const entry = lstatSync(location.file, { bigint: true });
    return !entry.isSymbolicLink() && entry.isFile() && identityOf(entry) === record;
  } catch {
    return false;
  }
}

// The state of the mark at the place. The CI predicate comes first: in a CI run nothing is read.
// A missing, unreadable, malformed or differently bound record, a link, a folder that is not a
// real folder at the expected place, and a place that changed while it was read are no mark.
export function inspectPersonalHost(
  place: PersonalHostPlace = processPlace(),
): PersonalHostReading {
  if (isCiEnvironment(place.environment)) return { state: 'ci' };
  const location = personalHostLocation(place);
  if (location === null) return { state: 'refused', file: null, reason: 'place_unknown' };
  const { file } = location;
  const folders = checkFolders(location, place.platform);
  if (folders === null) return { state: 'missing', file };
  if (!folders.ok) return { state: 'refused', file, reason: folders.reason };
  const read = readRecordText(file, place.platform);
  if (read.state === 'missing') return { state: 'missing', file };
  if (read.state === 'refused') return { state: 'refused', file, reason: read.reason };
  if (!unchangedSince(location, place.platform, folders.identities, read.identity))
    return { state: 'refused', file, reason: 'changed' };
  let record: PersonalHostRecord;
  try {
    record = parseRecord(read.text);
  } catch (error) {
    if (error instanceof RecordRefused) return { state: 'refused', file, reason: error.reason };
    return { state: 'refused', file, reason: 'malformed' };
  }
  return { state: 'marked', file, record, allowance: issueAllowance(record.subscription) };
}

// The allowance of this host, or null: in a CI run, and without a valid mark at the place.
export function readPersonalHost(
  place: PersonalHostPlace = processPlace(),
): PersonalHostAllowance | null {
  const reading = inspectPersonalHost(place);
  return reading.state === 'marked' ? reading.allowance : null;
}
