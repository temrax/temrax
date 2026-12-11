import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, posix, resolve, win32 } from 'node:path';
import { ConfigRefusal, loadConfig } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import { observationSettings } from '@temrax/core/observation';
import type { ObservationSettings, TelemetrySource } from '@temrax/core/observation';
import {
  analyze,
  buildReport,
  collect,
  openDestination,
  predicateById,
  readCommitDeliveries,
  readDeliveryMerges,
  readWorktrees,
  readWorkWindows,
  selectStream,
  streamLayout,
  writeReport,
  createInbox,
  GitReadFailure,
  type CollectResult,
  type DeliveryMerge,
  type DeliveryPredicate,
  type RunFacts,
} from '@temrax/observer';
import { bundledCatalog } from '@temrax/pricing';
import { parseResult, ResultRefusal } from '@temrax/schema';
import { parseObserverEvent, type ObservationStream } from '@temrax/schema/observer-event';
import { parseVerifyResult, VerifyResultRefusal } from '@temrax/schema/verify-result';
import {
  parseRouterJobRecord,
  RouterJobRecordRefusal,
  type RouterJobRecord,
} from '@temrax/schema/router-job-record';
import { createHash } from 'node:crypto';
import {
  attemptBillingsOf,
  attributeUsage,
  claudeTranscriptSource,
  codexRolloutSource,
  readRecordFile,
  readTelemetryRecord,
  routerJobRecordSource,
  routerProbeGateSource,
  routerResultSource,
  routerResultSourceFor,
  TelemetryRecordRefusal,
  verifyResultSource,
} from '@temrax/telemetry';
import type { AttemptBilling } from '@temrax/telemetry';
import type { Host } from './host.ts';
import { choice, parseOptions, requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { hostPath } from './settings.ts';

export const OBSERVE_OPTIONS = {
  '--repository': 'value',
  '--root': 'value',
  '--config-dir': 'value',
  '--stream': 'value',
  '--main': 'value',
  '--delivery-pattern': 'value',
  '--claude-projects': 'value',
  '--codex-sessions': 'value',
  '--router-results': 'list',
  '--router-job-records': 'list',
  '--verify-results': 'list',
  '--expect': 'list',
} as const;

const STREAMS = ['operational', 'evaluation'] as const;
const MAIN_REF = /^refs\/(?:heads|remotes)\/[A-Za-z0-9._/-]{1,240}$/u;
const ADAPTER_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
/** Any identifier the event schema allows as a delivery id. */
export const DEFAULT_DELIVERY_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
export const DEFAULT_MAIN = 'refs/remotes/origin/main';
const CLIENT_RECORD_BYTES = 64 * 1024 * 1024;
const RESULT_BYTES = 1024 * 1024;
// The router's result file name: only files of exactly this name below a results folder are read.
const RESULT_FILE = 'result.json';
// The verify result file `temrax verify run` writes; only files of exactly this name are read.
const VERIFY_RESULT_FILE = 'verify-result.json';
// The router job record's file names: beside a result (`route`, `review run`, `doctor`), or the
// name the pinned review starter gives it.
const JOB_RECORD_FILES: ReadonlySet<string> = new Set(['job-record.json', 'probe-record.json']);
const ROLLOUT_FILE = /^rollout-.*\.jsonl$/u;

interface ObserveRequest {
  readonly platform: NodeJS.Platform;
  readonly repository: string;
  readonly root: string;
  readonly configDir: string;
  readonly stream: ObservationStream;
  readonly main: string;
  readonly deliveryPattern: string;
  readonly claudeProjects: string;
  readonly claudeGiven: boolean;
  readonly codexSessions: string;
  readonly codexGiven: boolean;
  readonly routerResults: readonly string[];
  readonly routerJobRecords: readonly string[];
  readonly verifyResults: readonly string[];
  readonly expected: readonly string[];
}

function folderOption(host: Host, options: ParsedOptions, name: string, fallback: string) {
  const given = options.value(name);
  return given === undefined
    ? { path: fallback, given: false }
    : { path: resolve(hostPath(host, given, name)), given: true };
}

/**
 * How a folder the command reads from stands, asked of the file system without following a link:
 * `absent`, a real `folder`, or `refused` (a link, a junction, a file or anything else).
 */
export function rootState(
  platform: NodeJS.Platform,
  path: string,
): 'absent' | 'folder' | 'refused' {
  // The spelling is resolved first (a trailing separator or `.` would make the system follow a
  // link of the last name), then the folder must be what the operating system resolves it to: no
  // link, at its own name or among its parents.
  const resolved = resolve(path);
  const stat = lstatSync(resolved, { throwIfNoEntry: false });
  if (stat === undefined) return 'absent';
  if (!stat.isDirectory()) return 'refused';
  let real: string;
  try {
    real = realpathSync.native(resolved);
  } catch {
    return 'refused';
  }
  return folderKey(platform, real) === folderKey(platform, resolved) ? 'folder' : 'refused';
}

// Reads the request from the command line; every refusal happens before anything is read or written.
function observeRequest(host: Host, options: ParsedOptions): ObserveRequest {
  const repository = resolve(
    hostPath(host, requiredValue(options, '--repository'), '--repository'),
  );
  const root = options.value('--root');
  const configDir = options.value('--config-dir');
  const main = options.value('--main') ?? DEFAULT_MAIN;
  if (!MAIN_REF.test(main))
    throw new CliRefusal('invalid_option', 'option --main takes a full branch or remote ref name');
  const deliveryPattern = options.value('--delivery-pattern') ?? DEFAULT_DELIVERY_PATTERN;
  try {
    if (deliveryPattern.length === 0 || deliveryPattern.length > 200) throw new SyntaxError();
    new RegExp(deliveryPattern, 'u');
  } catch {
    throw new CliRefusal(
      'invalid_option',
      'option --delivery-pattern takes a pattern of 1 to 200 characters',
    );
  }
  const expected = options.values('--expect');
  if (
    !expected.every((name) => ADAPTER_ID.test(name)) ||
    new Set(expected).size !== expected.length
  )
    throw new CliRefusal('invalid_option', 'option --expect takes distinct adapter ids');
  const claude = folderOption(
    host,
    options,
    '--claude-projects',
    join(host.home, '.claude', 'projects'),
  );
  const codex = folderOption(
    host,
    options,
    '--codex-sessions',
    join(host.home, '.codex', 'sessions'),
  );
  const routerResults = options
    .values('--router-results')
    .map((value) => resolve(hostPath(host, value, '--router-results')));
  const routerJobRecords = options
    .values('--router-job-records')
    .map((value) => resolve(hostPath(host, value, '--router-job-records')));
  const verifyResults = options
    .values('--verify-results')
    .map((value) => resolve(hostPath(host, value, '--verify-results')));
  const request: ObserveRequest = {
    platform: host.platform,
    repository,
    root: root === undefined ? repository : resolve(hostPath(host, root, '--root')),
    configDir:
      configDir === undefined ? repository : resolve(hostPath(host, configDir, '--config-dir')),
    stream: choice(options, '--stream', STREAMS, 'operational'),
    main,
    deliveryPattern,
    claudeProjects: claude.path,
    claudeGiven: claude.given,
    codexSessions: codex.path,
    codexGiven: codex.given,
    routerResults,
    routerJobRecords,
    verifyResults,
    expected,
  };
  for (const [path, name] of [
    [request.repository, '--repository'],
    [request.root, '--root'],
    ...(claude.given ? [[claude.path, '--claude-projects']] : []),
    ...(codex.given ? [[codex.path, '--codex-sessions']] : []),
    ...routerResults.map((path) => [path, '--router-results']),
    ...routerJobRecords.map((path) => [path, '--router-job-records']),
    ...verifyResults.map((path) => [path, '--verify-results']),
  ] as const) {
    const state = rootState(host.platform, path);
    if (state === 'absent')
      throw new CliRefusal('source_missing', `the folder of option ${name} does not exist`);
    if (state === 'refused')
      throw new CliRefusal('source_refused', `the folder of option ${name} is a link or no folder`);
  }
  return request;
}

// The configuration of the repository (or `--config-dir`): its observation section in version 2,
// the documented defaults in version 1. The file is only read, never changed.
async function observeSettings(request: ObserveRequest): Promise<{
  readonly settings: ObservationSettings;
  readonly predicate: DeliveryPredicate;
}> {
  let config: EffectiveConfig;
  let settings: ObservationSettings;
  try {
    config = await loadConfig({ source: { kind: 'installation', directory: request.configDir } });
    settings = observationSettings(config);
  } catch (error) {
    if (error instanceof ConfigRefusal)
      throw new CliRefusal(
        'config_refused',
        `the configuration was refused: ${error.code}${error.layer ? ` (${error.layer})` : ''}`,
      );
    throw error;
  }
  const predicate = predicateById(settings.predicate);
  if (predicate === null)
    throw new CliRefusal('predicate_unknown', 'the configuration names no known predicate');
  return { settings, predicate };
}

// Every entry below a folder: a regular file whose name passes the test is `file`; a link (never
// followed: it may lead to or name a source file) and a folder that cannot be listed are
// `refused`, so the caller counts them instead of reading nothing in silence.
function* entriesBelow(
  folder: string,
  test: (name: string) => boolean,
): Generator<{ readonly path: string; readonly kind: 'file' | 'refused' }> {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    yield { path: folder, kind: 'refused' };
    return;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const path = join(folder, entry.name);
    if (entry.isSymbolicLink()) yield { path, kind: 'refused' };
    else if (entry.isDirectory()) yield* entriesBelow(path, test);
    else if (test(entry.name)) yield { path, kind: entry.isFile() ? 'file' : 'refused' };
  }
}

// Case is folded where the file system folds it (Windows, macOS) and kept elsewhere.
const folds = (platform: NodeJS.Platform) => platform === 'win32' || platform === 'darwin';

/**
 * A folder as a comparison key, by the path rules of the platform and nothing else: absolute, no
 * NUL, normalized by the platform's own path module, without trailing separators (on Windows `\`
 * and `/`; elsewhere only `/`, where a backslash is a character of a name), case folded only where
 * the file system folds it. Nothing here touches the file system: a folder a record names is only
 * text and is never resolved, so a recorded network share can never make the reading reach the
 * network. `null` for anything that is no absolute folder.
 */
export function folderKey(platform: NodeJS.Platform, folder: string): string | null {
  if (typeof folder !== 'string' || folder.length === 0 || folder.includes('\0')) return null;
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  if (!path.isAbsolute(folder)) return null;
  const normal = path.normalize(folder);
  const root = path.parse(normal).root;
  const trimmed =
    normal.length > root.length ? normal.replace(windows ? /[\\/]+$/u : /\/+$/u, '') : normal;
  return folds(platform) ? trimmed.toLowerCase() : trimmed;
}

// Claude Code names a project folder after the folder the session started in, every character
// other than an ASCII letter or digit replaced by a dash. The name is lossy, so it only selects
// candidate folders; each transcript's own recorded folder decides.
const claudeFolderName = (host: Host, folder: string) => {
  const name = folder.replace(/[^A-Za-z0-9]/gu, '-');
  return folds(host.platform) ? name.toLowerCase() : name;
};

interface SourceTally {
  read: number;
  refused: number;
  /** Lines a structure reading judged; those outside it, and the member names that put them there. */
  lines: number;
  outside: number;
  readonly outsideMembers: Set<string>;
}

interface Collected {
  readonly lines: string[];
  readonly sessions: Map<string, { worktree: string; since: string }>;
  readonly tallies: Map<string, SourceTally>;
}

function tally(collected: Collected, adapter: string): SourceTally {
  let entry = collected.tallies.get(adapter);
  if (entry === undefined)
    collected.tallies.set(
      adapter,
      (entry = { read: 0, refused: 0, lines: 0, outside: 0, outsideMembers: new Set() }),
    );
  return entry;
}

// One source file within its declared root, or `null` (counted as refused) for a link, a file
// outside the root or one above the bound.
function readSource(collected: Collected, adapter: string, root: string, file: string) {
  try {
    return readRecordFile(root, file, CLIENT_RECORD_BYTES);
  } catch (error) {
    if (!(error instanceof TelemetryRecordRefusal)) throw error;
    tally(collected, adapter).refused += 1;
    return null;
  }
}

// Reads one client record through its adapter and places its sessions in the worktree.
function readClientRecord(
  collected: Collected,
  source: TelemetrySource,
  record: { readonly bytes: Uint8Array },
  worktree: string,
  telemetry: { readonly stream: ObservationStream; readonly observedAt: string },
): void {
  const counts = tally(collected, source.adapter);
  counts.read += 1;
  // A line outside a structure reading is a gap in the journal; here only its count and the names
  // of the members that put it there are kept, never a value.
  const outside = (members: readonly string[]) => {
    counts.lines += 1;
    if (members.length === 0) return;
    counts.outside += 1;
    for (const name of members) counts.outsideMembers.add(name);
  };
  for (const line of readTelemetryRecord(source, record, { ...telemetry, context: {} }, outside)) {
    collected.lines.push(line);
    const event = parseObserverEvent(line);
    const session = event.context.session;
    if (session === undefined || event.occurredAt === null) continue;
    const known = collected.sessions.get(session);
    if (known === undefined || Date.parse(event.occurredAt) < Date.parse(known.since))
      collected.sessions.set(session, { worktree, since: event.occurredAt });
  }
}

const plainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const decodeText = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};
const parseLine = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

// The working folder a Codex rollout records in its first line (`session_meta`), read by exact
// type only to place the rollout; it is never written anywhere.
function rolloutFolder(bytes: Uint8Array): string | null {
  const end = bytes.indexOf(0x0a);
  const text = decodeText(end < 0 ? bytes : bytes.subarray(0, end));
  const first = text === null ? null : parseLine(text);
  if (!plainObject(first) || first.type !== 'session_meta' || !plainObject(first.payload))
    return null;
  const cwd = first.payload.cwd;
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : null;
}

// The working folder a Claude Code transcript records: the `cwd` of its first line that names one,
// read by exact type only to place the transcript; it is never written anywhere.
function transcriptFolder(bytes: Uint8Array): string | null {
  const text = decodeText(bytes);
  if (text === null) return null;
  for (const line of text.split('\n')) {
    const value = parseLine(line);
    if (!plainObject(value) || !Object.hasOwn(value, 'cwd')) continue;
    const cwd = value.cwd;
    return typeof cwd === 'string' && cwd.length > 0 ? cwd : null;
  }
  return null;
}

function readClients(
  host: Host,
  request: ObserveRequest,
  worktrees: readonly string[],
  collected: Collected,
  telemetry: { readonly stream: ObservationStream; readonly observedAt: string },
): void {
  // Each worktree by its folder as text, and the project folder names Claude Code gives them.
  const byFolder = new Map<string, string>();
  const claudeNames = new Set<string>();
  for (const worktree of worktrees) {
    const key = folderKey(host.platform, worktree);
    if (key === null) continue;
    byFolder.set(key, worktree);
    claudeNames.add(claudeFolderName(host, worktree));
  }
  // A record is read only when the folder it records is a current worktree of this repository.
  const place = (folder: string | null) => {
    const key = folder === null ? null : folderKey(host.platform, folder);
    return key === null ? undefined : byFolder.get(key);
  };
  const claude = claudeTranscriptSource.adapter;
  // A default root that does not exist holds nothing; one that is a link or no folder is refused.
  const claudeRoot = rootState(host.platform, request.claudeProjects);
  if (claudeRoot === 'refused') tally(collected, claude).refused += 1;
  if (claudeRoot === 'folder') {
    let projects;
    try {
      projects = readdirSync(request.claudeProjects, { withFileTypes: true });
    } catch {
      projects = null;
      tally(collected, claude).refused += 1;
    }
    for (const entry of projects ?? []) {
      if (!claudeNames.has(folds(host.platform) ? entry.name.toLowerCase() : entry.name)) continue;
      const folder = join(request.claudeProjects, entry.name);
      if (!entry.isDirectory()) {
        tally(collected, claude).refused += 1;
        continue;
      }
      for (const found of entriesBelow(folder, (name) => name.endsWith('.jsonl'))) {
        if (found.kind === 'refused') {
          tally(collected, claude).refused += 1;
          continue;
        }
        const record = readSource(collected, claude, request.claudeProjects, found.path);
        if (record === null) continue;
        const worktree = place(transcriptFolder(record.bytes));
        if (worktree !== undefined)
          readClientRecord(collected, claudeTranscriptSource, record, worktree, telemetry);
      }
    }
  }
  const codex = codexRolloutSource.adapter;
  const codexRoot = rootState(host.platform, request.codexSessions);
  if (codexRoot === 'refused') tally(collected, codex).refused += 1;
  if (codexRoot === 'folder')
    for (const found of entriesBelow(request.codexSessions, (name) => ROLLOUT_FILE.test(name))) {
      if (found.kind === 'refused') {
        tally(collected, codex).refused += 1;
        continue;
      }
      const record = readSource(collected, codex, request.codexSessions, found.path);
      if (record === null) continue;
      // A rollout of another folder belongs to another project and is not read.
      const worktree = place(rolloutFolder(record.bytes));
      if (worktree !== undefined)
        readClientRecord(collected, codexRolloutSource, record, worktree, telemetry);
    }
}

/** How one kind of result file is found, bound to its candidate and read. */
interface ResultKind {
  readonly roots: readonly string[];
  readonly file: string;
  readonly bytes: number;
  /** The adapter whose source counts the files read and refused. */
  readonly adapter: string;
  /** The candidate a result names (`null` for none), or `undefined` when the text is no result. */
  candidate(text: string): string | null | undefined;
  /**
   * The sources that read a result file; `readable` is whether its own reader accepted it, and
   * `digest` is the SHA-256 of its bytes.
   */
  sources(readable: boolean, digest: string): readonly TelemetrySource[];
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Where each result read went: the delivery it was journaled with, or left for a later run. */
type ResultPlaces = Map<string, { readonly delivery: string | null } | 'awaiting'>;

// Result files: each is journaled with the delivery its candidate commit binds to, or without one
// when it names no candidate; a result whose candidate binds to no delivery yet is left for a
// later run (its journal entry would otherwise change once the delivery merges) and counted.
async function readResults(
  request: ObserveRequest,
  kind: ResultKind,
  merges: readonly DeliveryMerge[],
  collected: Collected,
  telemetry: { readonly stream: ObservationStream; readonly observedAt: string },
  places: ResultPlaces = new Map(),
): Promise<number> {
  const records: {
    record: { bytes: Uint8Array };
    readable: boolean;
    candidate: string | null;
  }[] = [];
  const counts = tally(collected, kind.adapter);
  for (const root of kind.roots) {
    if (rootState(request.platform, root) !== 'folder') {
      counts.refused += 1;
      continue;
    }
    for (const found of entriesBelow(root, (name) => name === kind.file)) {
      if (found.kind === 'refused') {
        counts.refused += 1;
        continue;
      }
      let record;
      try {
        record = readRecordFile(root, found.path, kind.bytes);
      } catch (error) {
        if (!(error instanceof TelemetryRecordRefusal)) throw error;
        counts.refused += 1;
        continue;
      }
      counts.read += 1;
      let text: string | null;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(record.bytes);
      } catch {
        text = null;
      }
      const candidate = text === null ? undefined : kind.candidate(text);
      records.push({
        record,
        readable: candidate !== undefined,
        candidate: candidate ?? null,
      });
    }
  }
  const candidates = [
    ...new Set(records.flatMap((item) => (item.candidate === null ? [] : [item.candidate]))),
  ];
  const bound =
    candidates.length === 0
      ? new Map<string, string | null>()
      : await readCommitDeliveries(request.repository, {
          commits: candidates,
          merges,
          main: request.main,
        });
  let awaiting = 0;
  for (const { record, readable, candidate } of records) {
    const digest = sha256(record.bytes);
    const delivery = candidate === null ? null : (bound.get(candidate) ?? null);
    if (candidate !== null && delivery === null) {
      awaiting += 1;
      places.set(digest, 'awaiting');
      continue;
    }
    places.set(digest, { delivery });
    const context = delivery === null ? {} : { delivery };
    for (const source of kind.sources(readable, digest))
      collected.lines.push(...readTelemetryRecord(source, record, { ...telemetry, context }));
  }
  return awaiting;
}

interface JobRecordFile {
  readonly record: { readonly bytes: Uint8Array };
  // The record as its schema reads it, or null for a record of another version or form.
  readonly job: RouterJobRecord | null;
}

// Router job records below the given roots, by exact file name; a link or a file the record reader
// refuses is counted as refused, as for results.
function readJobRecordFiles(request: ObserveRequest, collected: Collected): JobRecordFile[] {
  // Without the option the source is not asked for, and the report names no count for it.
  if (request.routerJobRecords.length === 0) return [];
  const counts = tally(collected, routerJobRecordSource.adapter);
  const files: JobRecordFile[] = [];
  for (const root of request.routerJobRecords) {
    if (rootState(request.platform, root) !== 'folder') {
      counts.refused += 1;
      continue;
    }
    for (const found of entriesBelow(root, (name) => JOB_RECORD_FILES.has(name))) {
      if (found.kind === 'refused') {
        counts.refused += 1;
        continue;
      }
      let record;
      try {
        record = readRecordFile(root, found.path, RESULT_BYTES);
      } catch (error) {
        if (!(error instanceof TelemetryRecordRefusal)) throw error;
        counts.refused += 1;
        continue;
      }
      counts.read += 1;
      let job: RouterJobRecord | null;
      try {
        job = parseRouterJobRecord(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes));
      } catch (error) {
        if (!(error instanceof RouterJobRecordRefusal) && !(error instanceof TypeError))
          throw error;
        job = null;
      }
      files.push({ record, job });
    }
  }
  return files;
}

/** The result digests that a readable job record names: their inferred probe-gate gap is not read. */
// The results whose job record is read, each with its attempts' billing as the record keeps them
// (null for a record without attempts).
function coveredResults(
  files: readonly JobRecordFile[],
): ReadonlyMap<string, readonly AttemptBilling[] | null> {
  return new Map(
    files.flatMap(({ job }) => (job?.result == null ? [] : [[job.result, attemptBillingsOf(job)]])),
  );
}

// Job records go with their result: journaled with the delivery the result was journaled with, or
// left for a later run while the result waits for its delivery or was not handed over in this run
// (its events would otherwise change once it is). A record without a result (`doctor`'s probes) has
// no delivery; a record of another version or form is one gap of the adapter, never zero.
function readJobRecords(
  files: readonly JobRecordFile[],
  places: ResultPlaces,
  collected: Collected,
  telemetry: { readonly stream: ObservationStream; readonly observedAt: string },
): number {
  let awaiting = 0;
  for (const { record, job } of files) {
    let context = {};
    if (job !== null && job.result !== null) {
      const place = places.get(job.result);
      if (place === undefined || place === 'awaiting') {
        awaiting += 1;
        continue;
      }
      if (place.delivery !== null) context = { delivery: place.delivery };
    }
    collected.lines.push(
      ...readTelemetryRecord(routerJobRecordSource, record, { ...telemetry, context }),
    );
  }
  return awaiting;
}

// Router results: a result of another format is one gap of the result source; its probe gates are
// not known. A result whose job record is read has its probe calls there, so its probe gates are not
// inferred again.
const routerResults = (
  request: ObserveRequest,
  covered: ReadonlyMap<string, readonly AttemptBilling[] | null>,
): ResultKind => ({
  roots: request.routerResults,
  file: RESULT_FILE,
  bytes: RESULT_BYTES,
  adapter: routerResultSource.adapter,
  candidate(text) {
    try {
      const result = parseResult(text);
      return result.binding === null ? null : result.binding.candidate;
    } catch (error) {
      if (error instanceof ResultRefusal || error instanceof TypeError) return undefined;
      throw error;
    }
  },
  // With its job record, each attempt's events carry the billing the record keeps.
  sources: (readable, digest) =>
    !readable
      ? [routerResultSource]
      : covered.has(digest)
        ? [routerResultSourceFor(covered.get(digest) ?? null)]
        : [routerResultSource, routerProbeGateSource],
});

// The live verify result source: the `verify-result` adapter restricted to the verify result format
// version 1, the only format `temrax verify run` writes. A file of the earlier recorded format
// found among live results is an unknown format version here, a gap and never an outcome.
const liveVerifyResultSource: TelemetrySource = Object.freeze({
  ...verifyResultSource,
  formatVersions: Object.freeze(['1']),
});

// Verify results of `temrax verify run`: the candidate is read by the format's own reader; a file
// it refuses is journaled without a delivery and becomes one gap of the source, never an outcome.
const verifyResults = (request: ObserveRequest): ResultKind => ({
  roots: request.verifyResults,
  file: VERIFY_RESULT_FILE,
  bytes: RESULT_BYTES,
  adapter: verifyResultSource.adapter,
  candidate(text) {
    try {
      return parseVerifyResult(text).candidate;
    } catch (error) {
      if (error instanceof VerifyResultRefusal || error instanceof TypeError) return undefined;
      throw error;
    }
  },
  sources: () => [liveVerifyResultSource],
});

async function journalLinesOf(destination: { lines(): AsyncIterable<string> }) {
  const lines: string[] = [];
  try {
    for await (const line of destination.lines()) lines.push(line);
  } catch {
    // A destination that cannot be read gives the lines read so far; the collector's status says why.
  }
  return lines;
}

/**
 * `temrax observe`: reads this host's telemetry of the repository (Claude Code transcripts and
 * Codex rollouts of its worktrees, router results, verify results), its deliveries and work windows from Git,
 * appends everything to the journal of one stream through the inbox and the collector, and writes
 * the report of that stream below the observation namespace. It needs no router, no network and no
 * procedure package, and it writes nothing outside the namespace.
 */
export async function observe(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, OBSERVE_OPTIONS);
  const request = observeRequest(host, options);
  const { settings, predicate } = await observeSettings(request);
  const observedAt = new Date().toISOString();
  const telemetry = { stream: request.stream, observedAt };
  let merges;
  let worktrees;
  try {
    merges = await readDeliveryMerges(request.repository, {
      main: request.main,
      idPattern: request.deliveryPattern,
    });
    worktrees = await readWorktrees(request.repository);
  } catch (error) {
    if (error instanceof GitReadFailure)
      throw new CliRefusal(
        'repository_unreadable',
        'Git could not read the repository or its main line',
      );
    throw error;
  }
  const collected: Collected = { lines: [], sessions: new Map(), tallies: new Map() };
  tally(collected, claudeTranscriptSource.adapter);
  tally(collected, codexRolloutSource.adapter);
  readClients(host, request, worktrees, collected, telemetry);
  const windows = await readWorkWindows(request.repository, {
    sessions: [...collected.sessions].map(([session, place]) => ({ session, ...place })),
    merges: merges.merges,
    main: request.main,
    observedAt,
    stream: request.stream,
  });
  collected.lines.push(...windows.lines);
  const jobRecordFiles = readJobRecordFiles(request, collected);
  const resultPlaces: ResultPlaces = new Map();
  const awaiting = await readResults(
    request,
    routerResults(request, coveredResults(jobRecordFiles)),
    merges.merges,
    collected,
    telemetry,
    resultPlaces,
  );
  const jobRecordsAwaiting = readJobRecords(jobRecordFiles, resultPlaces, collected, telemetry);
  const verifyAwaiting =
    request.verifyResults.length === 0
      ? 0
      : await readResults(request, verifyResults(request), merges.merges, collected, telemetry);

  // Every event goes through the inbox (filter, validation) and the collector (the journal's owner).
  const inbox = createInbox({ root: request.root, settings });
  const emitted = { written: 0, refused: 0, failed: 0 };
  for (const line of collected.lines) emitted[inbox.emit(JSON.parse(line)).status] += 1;
  const layout = streamLayout(request.root, settings, request.stream);
  const destination = openDestination(layout, settings.destination);
  const collection: CollectResult = await collect({
    root: request.root,
    settings,
    stream: request.stream,
    destination,
  });
  const selected = selectStream(await journalLinesOf(destination), request.stream);
  const deliveries = [...new Set(merges.merges.map((merge) => merge.delivery))].map((delivery) => ({
    delivery,
    merges: merges.merges.filter((merge) => merge.delivery === delivery),
  }));
  const analysis = analyze({
    journalLines: selected.lines,
    attribution: attributeUsage(selected.lines),
    deliveries,
    predicate,
    catalog: bundledCatalog,
    expectedSources: request.expected,
  });
  const run: RunFacts = {
    collect: collection.status,
    sources: [...collected.tallies]
      .map(([adapter, counts]) => ({
        adapter,
        read: counts.read,
        refused: counts.refused,
        lines: counts.lines,
        outside: counts.outside,
        outsideMembers: [...counts.outsideMembers].sort(),
      }))
      .sort((a, b) => (a.adapter < b.adapter ? -1 : a.adapter > b.adapter ? 1 : 0)),
    sessions: { placed: windows.placed, unplaced: windows.unplaced },
    merges: {
      delivered: merges.merges.length,
      unregistered: merges.unregistered,
    },
    routerResultsAwaitingBinding: awaiting,
    olderReadingKept: collection.olderReadingKept,
  };
  const report = buildReport({
    analysis,
    journalLines: selected.lines,
    stream: request.stream,
    otherStreamEntries: selected.otherStream,
    observedAt,
    run,
  });
  const written = writeReport(request.root, settings, report);
  const exit = collection.status === 'collected' ? EXIT.passed : EXIT.domainBlocked;
  host.write(
    JSON.stringify({
      command: 'observe',
      exit,
      stream: request.stream,
      collect: collection.status,
      emitted,
      appended: collection.appended,
      journalLines: selected.lines.length,
      deliveries: report.deliveries.length,
      gaps: report.gaps.length,
      report: written.markdown,
      reportJson: written.json,
      // The report's run facts name router results only; the job records and verify results left
      // for a later run are named here.
      routerJobRecordsAwaiting: jobRecordsAwaiting,
      verifyResultsAwaitingBinding: verifyAwaiting,
    }),
  );
  return exit;
}
