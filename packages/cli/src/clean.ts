// Explicit, user-invoked cleanup for safe, redundant files in `<home>/.temrax` (V1.506).
// Preview by default; `--apply` removes only known superseded Temrax files (old observation reports
// while keeping both the newest report pair and the last successful collection pair, old session
// marks, old verify notes, and old failed helper builds). Proofs, journals, verification evidence,
// keys, unknown user files, and active job/slot folders are never deleted.
import { lstatSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Host } from './host.ts';
import { rootState } from './observe-root.ts';
import { parseOptions } from './options.ts';
import { CliRefusal, EXIT, type ExitCode } from './outcome.ts';
import { placesOf, realHome } from './places.ts';
import { verifyPlaces } from './verify-plan.ts';

const DEFAULT_OLDER_THAN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const POSITIVE_DAYS = /^[1-9]\d{0,4}$/u;
// Matches `packages/observer/src/collection-state.ts` (`20301231T235959123Z.json` / `.md`).
const REPORT_FILE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d*)Z\.(json|md)$/u;
const SHA256_JSON = /^[0-9a-f]{64}\.json$/u;
const SHA256_FILE = /^[0-9a-f]{64}$/u;
const COMMIT_JSON = /^(?:[0-9a-f]{40}|[0-9a-f]{64})\.json$/u;

interface Bucket {
  files: number;
  bytes: number;
}

interface Candidate {
  readonly path: string;
  readonly kind: 'file' | 'dir';
  readonly files: number;
  readonly bytes: number;
  readonly category: 'supersededReports' | 'sessionMarks' | 'verifyNotes' | 'failedHelpers';
}

const emptyBucket = (): Bucket => ({ files: 0, bytes: 0 });

function parseReportFile(name: string): {
  readonly stamp: string;
  readonly at: string;
  readonly atMs: number;
  readonly ext: 'json' | 'md';
} | null {
  const match = REPORT_FILE.exec(name);
  if (match === null) return null;
  const [, year, month, day, hour, minute, second, fraction, ext] = match;
  const at = `${year}-${month}-${day}T${hour}:${minute}:${second}${fraction ? `.${fraction}` : ''}Z`;
  const date = new Date(`${at.slice(0, 19)}Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== at.slice(0, 19))
    return null;
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs)) return null;
  return {
    stamp: name.slice(0, -(ext!.length + 1)),
    at,
    atMs,
    ext: ext as 'json' | 'md',
  };
}

function safeReaddir(platform: NodeJS.Platform, dir: string): readonly string[] {
  if (rootState(platform, dir) !== 'folder') return [];
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Measures all regular files in a real directory tree without following any symlink. */
function measureTree(platform: NodeJS.Platform, root: string): Bucket {
  const total = emptyBucket();
  if (rootState(platform, root) !== 'folder') return total;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const name of safeReaddir(platform, dir)) {
      const full = join(dir, name);
      const stat = lstatSync(full, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isFile()) {
        total.files += 1;
        total.bytes += stat.size;
      } else if (stat.isDirectory()) {
        stack.push(full);
      }
    }
  }
  return total;
}

function isSuccessfulCollectionReport(fullPath: string, stream: string, at: string): boolean {
  try {
    const report = JSON.parse(readFileSync(fullPath, 'utf8')) as {
      readonly run?: { readonly collect?: unknown };
      readonly stream?: unknown;
      readonly observedAt?: unknown;
    };
    return (
      report?.run?.collect === 'collected' && report.stream === stream && report.observedAt === at
    );
  } catch {
    return false;
  }
}

function collectObservation(
  platform: NodeJS.Platform,
  observationRoot: string,
  cutoffMs: number,
  candidates: Candidate[],
  journals: Bucket,
): void {
  if (rootState(platform, observationRoot) !== 'folder') return;

  const visitStream = (streamDir: string, streamName: string) => {
    if (rootState(platform, streamDir) !== 'folder') return;
    const journalSize = measureTree(platform, join(streamDir, 'journal'));
    journals.files += journalSize.files;
    journals.bytes += journalSize.bytes;

    const reportsDir = join(streamDir, 'reports');
    if (rootState(platform, reportsDir) !== 'folder') return;

    const entries: {
      readonly path: string;
      readonly stamp: string;
      readonly at: string;
      readonly atMs: number;
      readonly ext: 'json' | 'md';
      readonly mtimeMs: number;
      readonly size: number;
    }[] = [];
    for (const name of safeReaddir(platform, reportsDir)) {
      const parsed = parseReportFile(name);
      if (parsed === null) continue;
      const full = join(reportsDir, name);
      const stat = lstatSync(full, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
      entries.push({ path: full, ...parsed, mtimeMs: stat.mtimeMs, size: stat.size });
    }
    if (entries.length === 0) return;

    const protectedStamps = new Set<string>();
    const byTimeDesc = [...entries].sort(
      (a, b) => b.atMs - a.atMs || b.stamp.localeCompare(a.stamp),
    );
    // Always preserve the newest report stamp overall (matching `readCollectionState`).
    protectedStamps.add(byTimeDesc[0]!.stamp);
    // Always preserve the last successful collection and its `.md` twin (matching `lastSuccessfulCollection`).
    for (const entry of byTimeDesc) {
      if (entry.ext !== 'json') continue;
      if (isSuccessfulCollectionReport(entry.path, streamName, entry.at)) {
        protectedStamps.add(entry.stamp);
        break;
      }
    }

    for (const entry of entries) {
      if (protectedStamps.has(entry.stamp)) continue;
      if (entry.atMs < cutoffMs && entry.mtimeMs < cutoffMs) {
        candidates.push({
          path: entry.path,
          kind: 'file',
          files: 1,
          bytes: entry.size,
          category: 'supersededReports',
        });
      }
    }
  };

  for (const projectName of safeReaddir(platform, observationRoot)) {
    const obsBase = join(observationRoot, projectName, '.temrax', 'observation');
    if (rootState(platform, obsBase) !== 'folder') continue;
    for (const streamName of safeReaddir(platform, obsBase)) {
      const streamDir = join(obsBase, streamName);
      if (streamName === 'private') {
        for (const person of safeReaddir(platform, streamDir))
          visitStream(join(streamDir, person), 'private');
      } else {
        visitStream(streamDir, streamName);
      }
    }
  }
}

function collectFlatFiles(
  platform: NodeJS.Platform,
  dir: string,
  cutoffMs: number,
  category: 'sessionMarks' | 'verifyNotes',
  candidates: Candidate[],
  pattern: RegExp,
): void {
  if (rootState(platform, dir) !== 'folder') return;
  for (const name of safeReaddir(platform, dir)) {
    if (!pattern.test(name)) continue;
    const full = join(dir, name);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    if (stat.mtimeMs < cutoffMs) {
      candidates.push({ path: full, kind: 'file', files: 1, bytes: stat.size, category });
    }
  }
}

function collectFailedHelpers(
  platform: NodeJS.Platform,
  helpersRoot: string,
  cutoffMs: number,
  candidates: Candidate[],
): void {
  if (rootState(platform, helpersRoot) !== 'folder') return;
  for (const variant of safeReaddir(platform, helpersRoot)) {
    const variantDir = join(helpersRoot, variant);
    if (rootState(platform, variantDir) !== 'folder') continue;
    for (const name of safeReaddir(platform, variantDir)) {
      if (!name.startsWith('failed-')) continue;
      const full = join(variantDir, name);
      if (rootState(platform, full) !== 'folder') continue;
      const stat = lstatSync(full, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      if (stat.mtimeMs < cutoffMs) {
        const size = measureTree(platform, full);
        candidates.push({
          path: full,
          kind: 'dir',
          files: Math.max(1, size.files),
          bytes: size.bytes,
          category: 'failedHelpers',
        });
      }
    }
  }
}

function parseOlderThanDays(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_OLDER_THAN_DAYS;
  if (!POSITIVE_DAYS.test(raw))
    throw new CliRefusal('invalid_option', '--older-than requires a positive whole number of days');
  return Number(raw);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export async function clean(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, { '--apply': 'flag', '--older-than': 'value' });
  const apply = options.flag('--apply');
  const olderThanDays = parseOlderThanDays(options.value('--older-than'));
  const places = placesOf(realHome(host.home));
  const state = rootState(host.platform, places.root);
  if (state === 'refused')
    throw new CliRefusal(
      'state_refused',
      `Refused to clean ${places.root}: the folder is a link or not a real directory.`,
    );

  const nowMs = (host.now?.() ?? new Date()).getTime();
  const cutoffMs = nowMs - olderThanDays * DAY_MS;

  const reclaimableByCategory = {
    supersededReports: emptyBucket(),
    sessionMarks: emptyBucket(),
    verifyNotes: emptyBucket(),
    failedHelpers: emptyBucket(),
  };
  const keptByCategory = {
    observationJournals: emptyBucket(),
    verifyEvidence: emptyBucket(),
    verifyResults: emptyBucket(),
    routerResults: emptyBucket(),
  };
  const candidates: Candidate[] = [];

  if (state === 'folder') {
    const verify = verifyPlaces(places.state);
    collectObservation(
      host.platform,
      join(places.state, 'observation'),
      cutoffMs,
      candidates,
      keptByCategory.observationJournals,
    );
    collectFlatFiles(
      host.platform,
      places.sessionMarks,
      cutoffMs,
      'sessionMarks',
      candidates,
      SHA256_JSON,
    );
    collectFlatFiles(
      host.platform,
      join(verify.root, 'criteria'),
      cutoffMs,
      'verifyNotes',
      candidates,
      SHA256_FILE,
    );
    collectFlatFiles(
      host.platform,
      join(verify.root, 'ended'),
      cutoffMs,
      'verifyNotes',
      candidates,
      COMMIT_JSON,
    );
    collectFailedHelpers(host.platform, join(places.root, 'helpers'), cutoffMs, candidates);

    keptByCategory.verifyEvidence = measureTree(host.platform, verify.evidence);
    const results = measureTree(host.platform, verify.results);
    const verifyJournal = measureTree(host.platform, verify.journal);
    keptByCategory.verifyResults = {
      files: results.files + verifyJournal.files,
      bytes: results.bytes + verifyJournal.bytes,
    };
    keptByCategory.routerResults = measureTree(host.platform, places.routerResults);
  }

  const reclaimable = emptyBucket();
  for (const item of candidates) {
    reclaimable.files += item.files;
    reclaimable.bytes += item.bytes;
    reclaimableByCategory[item.category].files += item.files;
    reclaimableByCategory[item.category].bytes += item.bytes;
  }

  const removed = emptyBucket();
  if (apply) {
    for (const item of candidates) {
      try {
        if (rootState(host.platform, dirname(item.path)) !== 'folder') continue;
        const stat = lstatSync(item.path, { throwIfNoEntry: false });
        if (!stat || stat.isSymbolicLink()) continue;
        if (item.kind === 'file' && stat.isFile()) {
          unlinkSync(item.path);
          removed.files += item.files;
          removed.bytes += item.bytes;
        } else if (
          item.kind === 'dir' &&
          stat.isDirectory() &&
          rootState(host.platform, item.path) === 'folder'
        ) {
          rmSync(item.path, { recursive: true, force: true });
          removed.files += item.files;
          removed.bytes += item.bytes;
        }
      } catch {
        // Leave locked or concurrently removed entries untouched.
      }
    }
  }

  const keptTotal = {
    files:
      keptByCategory.observationJournals.files +
      keptByCategory.verifyEvidence.files +
      keptByCategory.verifyResults.files +
      keptByCategory.routerResults.files,
    bytes:
      keptByCategory.observationJournals.bytes +
      keptByCategory.verifyEvidence.bytes +
      keptByCategory.verifyResults.bytes +
      keptByCategory.routerResults.bytes,
  };

  const applyCmd =
    olderThanDays === DEFAULT_OLDER_THAN_DAYS
      ? 'temrax clean --apply'
      : `temrax clean --apply --older-than ${olderThanDays}`;
  const keptSentence =
    'Proofs, observation journals, verification evidence, and active job folders are kept.';
  const message = apply
    ? removed.files > 0
      ? `Removed ${removed.files} old files (${formatBytes(removed.bytes)}) older than ${olderThanDays} days. ${keptSentence}`
      : `Nothing to remove older than ${olderThanDays} days. ${keptSentence}`
    : reclaimable.files > 0
      ? `Preview: ${reclaimable.files} old files (${formatBytes(reclaimable.bytes)}) older than ${olderThanDays} days can be removed with "${applyCmd}". ${keptSentence}`
      : `Preview: nothing to remove older than ${olderThanDays} days. ${keptSentence}`;

  host.write(
    JSON.stringify({
      command: 'clean',
      exit: EXIT.passed,
      mode: apply ? 'apply' : 'preview',
      olderThanDays,
      reclaimable: { ...reclaimable, categories: reclaimableByCategory },
      removed,
      kept: { ...keptTotal, categories: keptByCategory },
      message,
    }),
  );
  return EXIT.passed;
}
