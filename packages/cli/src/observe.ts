import { lstatSync, readdirSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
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
import {
  attributeUsage,
  claudeTranscriptSource,
  codexRolloutSource,
  readRecordFile,
  readTelemetryRecord,
  routerProbeGateSource,
  routerResultSource,
  TelemetryRecordRefusal,
} from '@temrax/telemetry';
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
  '--registry': 'value',
  '--delivery-pattern': 'value',
  '--claude-projects': 'value',
  '--codex-sessions': 'value',
  '--router-results': 'list',
  '--expect': 'list',
} as const;

const STREAMS = ['operational', 'evaluation'] as const;
const MAIN_REF = /^refs\/(?:heads|remotes)\/[A-Za-z0-9._/-]{1,240}$/u;
const REPOSITORY_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._/-]{1,240}$/u;
const ADAPTER_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
/** Any identifier the event schema allows as a delivery id. */
export const DEFAULT_DELIVERY_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
export const DEFAULT_REGISTRY = 'docs/delivery/packages.md';
export const DEFAULT_MAIN = 'refs/remotes/origin/main';
const CLIENT_RECORD_BYTES = 64 * 1024 * 1024;
const RESULT_BYTES = 1024 * 1024;
// The router's result file name: only files of exactly this name below a results folder are read.
const RESULT_FILE = 'result.json';
const ROLLOUT_FILE = /^rollout-.*\.jsonl$/u;

interface ObserveRequest {
  readonly repository: string;
  readonly root: string;
  readonly configDir: string;
  readonly stream: ObservationStream;
  readonly main: string;
  readonly registry: string;
  readonly deliveryPattern: string;
  readonly claudeProjects: string;
  readonly claudeGiven: boolean;
  readonly codexSessions: string;
  readonly codexGiven: boolean;
  readonly routerResults: readonly string[];
  readonly expected: readonly string[];
}

function folderOption(host: Host, options: ParsedOptions, name: string, fallback: string) {
  const given = options.value(name);
  return given === undefined
    ? { path: fallback, given: false }
    : { path: hostPath(host, given, name), given: true };
}

const isFolder = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

// Reads the request from the command line; every refusal happens before anything is read or written.
function observeRequest(host: Host, options: ParsedOptions): ObserveRequest {
  const repository = hostPath(host, requiredValue(options, '--repository'), '--repository');
  const root = options.value('--root');
  const configDir = options.value('--config-dir');
  const main = options.value('--main') ?? DEFAULT_MAIN;
  if (!MAIN_REF.test(main))
    throw new CliRefusal('invalid_option', 'option --main takes a full branch or remote ref name');
  const registry = options.value('--registry') ?? DEFAULT_REGISTRY;
  if (!REPOSITORY_PATH.test(registry))
    throw new CliRefusal('invalid_option', 'option --registry takes a repository file path');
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
    .map((value) => hostPath(host, value, '--router-results'));
  const request: ObserveRequest = {
    repository,
    root: root === undefined ? repository : hostPath(host, root, '--root'),
    configDir: configDir === undefined ? repository : hostPath(host, configDir, '--config-dir'),
    stream: choice(options, '--stream', STREAMS, 'operational'),
    main,
    registry,
    deliveryPattern,
    claudeProjects: claude.path,
    claudeGiven: claude.given,
    codexSessions: codex.path,
    codexGiven: codex.given,
    routerResults,
    expected,
  };
  for (const [path, name] of [
    [request.repository, '--repository'],
    [request.root, '--root'],
    ...(claude.given ? [[claude.path, '--claude-projects']] : []),
    ...(codex.given ? [[codex.path, '--codex-sessions']] : []),
    ...routerResults.map((path) => [path, '--router-results']),
  ] as const)
    if (!isFolder(path))
      throw new CliRefusal('source_missing', `the folder of option ${name} does not exist`);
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

// Every file below a folder whose name passes the test; links and junctions are never followed.
function* filesBelow(folder: string, test: (name: string) => boolean): Generator<string> {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) yield* filesBelow(path, test);
    else if (entry.isFile() && test(entry.name)) yield path;
  }
}

// A folder as text, compared without case on Windows and macOS. Nothing here touches the file
// system: a folder a rollout records is only text, and a network share (`\\host\…`) is never
// resolved, so reading a record can never reach the network.
function comparable(host: Host, folder: string): string | null {
  if (folder.includes('\0') || /^[\\/]{2}/u.test(folder)) return null;
  const path = host.platform === 'win32' ? win32 : posix;
  if (!path.isAbsolute(folder)) return null;
  const normal = path.normalize(folder).replace(/[\\/]+$/u, '');
  return host.platform === 'win32' || host.platform === 'darwin' ? normal.toLowerCase() : normal;
}

// Claude Code names a project folder after the folder the session started in, every character
// other than an ASCII letter or digit replaced by a dash.
const claudeFolderName = (folder: string) => folder.replace(/[^A-Za-z0-9]/gu, '-');

interface SourceTally {
  read: number;
  refused: number;
}

interface Collected {
  readonly lines: string[];
  readonly sessions: Map<string, { worktree: string; since: string }>;
  readonly tallies: Map<string, SourceTally>;
}

function tally(collected: Collected, adapter: string): SourceTally {
  let entry = collected.tallies.get(adapter);
  if (entry === undefined) collected.tallies.set(adapter, (entry = { read: 0, refused: 0 }));
  return entry;
}

// Reads one client file through its adapter and places its sessions in the worktree.
function readClientFile(
  collected: Collected,
  source: TelemetrySource,
  root: string,
  file: string,
  worktree: string,
  telemetry: { readonly stream: ObservationStream; readonly observedAt: string },
): void {
  const counts = tally(collected, source.adapter);
  let record;
  try {
    record = readRecordFile(root, file, CLIENT_RECORD_BYTES);
  } catch (error) {
    if (!(error instanceof TelemetryRecordRefusal)) throw error;
    counts.refused += 1;
    return;
  }
  counts.read += 1;
  for (const line of readTelemetryRecord(source, record, { ...telemetry, context: {} })) {
    collected.lines.push(line);
    const event = parseObserverEvent(line);
    const session = event.context.session;
    if (session === undefined || event.occurredAt === null) continue;
    const known = collected.sessions.get(session);
    if (known === undefined || Date.parse(event.occurredAt) < Date.parse(known.since))
      collected.sessions.set(session, { worktree, since: event.occurredAt });
  }
}

// The working folder a Codex rollout records in its first line (`session_meta`), read by exact
// type only to place the rollout; it is never written anywhere.
function rolloutFolder(bytes: Uint8Array): string | null {
  const end = bytes.indexOf(0x0a);
  let first: unknown;
  try {
    first = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(end < 0 ? bytes : bytes.subarray(0, end)),
    );
  } catch {
    return null;
  }
  if (typeof first !== 'object' || first === null || Array.isArray(first)) return null;
  const { type, payload } = first as Record<string, unknown>;
  if (
    type !== 'session_meta' ||
    typeof payload !== 'object' ||
    payload === null ||
    Array.isArray(payload)
  )
    return null;
  const cwd = (payload as Record<string, unknown>).cwd;
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : null;
}

function readClients(
  host: Host,
  request: ObserveRequest,
  worktrees: readonly string[],
  collected: Collected,
  telemetry: { readonly stream: ObservationStream; readonly observedAt: string },
): void {
  // Each worktree by its resolved folder and by the project folder name Claude Code gives it.
  const byFolder = new Map<string, string>();
  const byClaudeName = new Map<string, string[]>();
  for (const worktree of worktrees) {
    const key = comparable(host, worktree);
    if (key === null) continue;
    byFolder.set(key, worktree);
    const name = claudeFolderName(worktree).toLowerCase();
    byClaudeName.set(name, [...(byClaudeName.get(name) ?? []), worktree]);
  }
  if (isFolder(request.claudeProjects))
    for (const entry of readdirSync(request.claudeProjects, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const matches = byClaudeName.get(entry.name.toLowerCase()) ?? [];
      // Only a project folder of exactly one worktree of this repository is read.
      if (matches.length !== 1) continue;
      for (const file of filesBelow(join(request.claudeProjects, entry.name), (name) =>
        name.endsWith('.jsonl'),
      ))
        readClientFile(
          collected,
          claudeTranscriptSource,
          request.claudeProjects,
          file,
          matches[0]!,
          telemetry,
        );
    }
  if (isFolder(request.codexSessions))
    for (const file of filesBelow(request.codexSessions, (name) => ROLLOUT_FILE.test(name))) {
      let record;
      try {
        record = readRecordFile(request.codexSessions, file, CLIENT_RECORD_BYTES);
      } catch (error) {
        if (!(error instanceof TelemetryRecordRefusal)) throw error;
        continue;
      }
      const folder = rolloutFolder(record.bytes);
      const key = folder === null ? null : comparable(host, folder);
      const worktree = key === null ? undefined : byFolder.get(key);
      // A rollout of another folder belongs to another project and is not read.
      if (worktree === undefined) continue;
      readClientFile(
        collected,
        codexRolloutSource,
        request.codexSessions,
        file,
        worktree,
        telemetry,
      );
    }
}

// Router results: each is journaled with the delivery its reviewed commit binds to, or without
// one when it names no candidate; a result whose candidate binds to no delivery yet is left for a
// later run (its journal entry would otherwise change once the delivery merges) and counted.
async function readRouterResults(
  request: ObserveRequest,
  merges: readonly DeliveryMerge[],
  collected: Collected,
  telemetry: { readonly stream: ObservationStream; readonly observedAt: string },
): Promise<number> {
  const records: {
    record: { bytes: Uint8Array };
    readable: boolean;
    candidate: string | null;
  }[] = [];
  const counts = tally(collected, routerResultSource.adapter);
  for (const root of request.routerResults)
    for (const file of filesBelow(root, (name) => name === RESULT_FILE)) {
      let record;
      try {
        record = readRecordFile(root, file, RESULT_BYTES);
      } catch (error) {
        if (!(error instanceof TelemetryRecordRefusal)) throw error;
        counts.refused += 1;
        continue;
      }
      counts.read += 1;
      let candidate: string | null = null;
      let readable = false;
      try {
        const result = parseResult(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes));
        candidate = result.binding === null ? null : result.binding.candidate;
        readable = true;
      } catch (error) {
        if (!(error instanceof ResultRefusal) && !(error instanceof TypeError)) throw error;
      }
      records.push({ record, readable, candidate });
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
    const delivery = candidate === null ? null : (bound.get(candidate) ?? null);
    if (candidate !== null && delivery === null) {
      awaiting += 1;
      continue;
    }
    const context = delivery === null ? {} : { delivery };
    // A result of another format is one gap of the result source; its probe gates are not known.
    for (const source of readable
      ? [routerResultSource, routerProbeGateSource]
      : [routerResultSource])
      collected.lines.push(...readTelemetryRecord(source, record, { ...telemetry, context }));
  }
  return awaiting;
}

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
 * Codex rollouts of its worktrees, router results), its deliveries and work windows from Git,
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
      registry: request.registry,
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
  const awaiting = await readRouterResults(request, merges.merges, collected, telemetry);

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
      .map(([adapter, counts]) => ({ adapter, ...counts }))
      .sort((a, b) => (a.adapter < b.adapter ? -1 : a.adapter > b.adapter ? 1 : 0)),
    sessions: { placed: windows.placed, unplaced: windows.unplaced },
    merges: {
      delivered: merges.merges.length,
      unregistered: merges.unregistered,
      ambiguous: merges.ambiguous,
    },
    routerResultsAwaitingBinding: awaiting,
  };
  const report = buildReport({
    analysis,
    journalLines: selected.lines,
    stream: request.stream,
    otherStreamEntries: selected.otherStream,
    observedAt,
    catalog: bundledCatalog,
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
    }),
  );
  return exit;
}
