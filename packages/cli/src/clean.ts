// Explicit, user-invoked cleanup for safe, redundant files in `<home>/.temrax` (V1.506).
// Preview by default; `--apply` removes only superseded reports, old session marks, old verify
// notes, and old failed helper builds. Proofs, journals, verification evidence, keys, and active
// job/slot folders are never deleted.
import { lstatSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Host } from './host.ts';
import { rootState } from './observe-root.ts';
import { parseOptions } from './options.ts';
import { CliRefusal, EXIT, type ExitCode } from './outcome.ts';
import { placesOf, realHome } from './places.ts';
import { verifyPlaces } from './verify-plan.ts';

const DEFAULT_OLDER_THAN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const POSITIVE_DAYS = /^[1-9]\d{0,4}$/u;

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

function safeReaddir(dir: string): readonly string[] {
  try {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return [];
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Measures all regular files in a real directory tree without following any symlink. */
function measureTree(root: string): Bucket {
  const total = emptyBucket();
  const rootStat = lstatSync(root, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink()) return total;
  if (rootStat.isFile()) return { files: 1, bytes: rootStat.size };
  if (!rootStat.isDirectory()) return total;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const name of safeReaddir(dir)) {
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

function collectObservation(
  observationRoot: string,
  cutoffMs: number,
  candidates: Candidate[],
  journals: Bucket,
): void {
  const rootStat = lstatSync(observationRoot, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;

  const visitStream = (streamDir: string) => {
    const journalSize = measureTree(join(streamDir, 'journal'));
    journals.files += journalSize.files;
    journals.bytes += journalSize.bytes;

    const reportsDir = join(streamDir, 'reports');
    const entries: {
      readonly path: string;
      readonly name: string;
      readonly ext: '.md' | '.json';
      readonly mtimeMs: number;
      readonly size: number;
    }[] = [];
    for (const name of safeReaddir(reportsDir)) {
      const ext = name.endsWith('.md') ? '.md' : name.endsWith('.json') ? '.json' : null;
      if (ext === null) continue;
      const full = join(reportsDir, name);
      const stat = lstatSync(full, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
      entries.push({ path: full, name, ext, mtimeMs: stat.mtimeMs, size: stat.size });
    }
    for (const ext of ['.md', '.json'] as const) {
      const group = entries
        .filter((entry) => entry.ext === ext)
        .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
      // Always keep the newest report file of each kind per stream.
      for (const entry of group.slice(1)) {
        if (entry.mtimeMs < cutoffMs) {
          candidates.push({
            path: entry.path,
            kind: 'file',
            files: 1,
            bytes: entry.size,
            category: 'supersededReports',
          });
        }
      }
    }
  };

  for (const projectName of safeReaddir(observationRoot)) {
    const obsBase = join(observationRoot, projectName, '.temrax', 'observation');
    for (const streamName of safeReaddir(obsBase)) {
      const streamDir = join(obsBase, streamName);
      if (streamName === 'private') {
        for (const person of safeReaddir(streamDir)) visitStream(join(streamDir, person));
      } else {
        visitStream(streamDir);
      }
    }
  }
}

function collectFlatFiles(
  dir: string,
  cutoffMs: number,
  category: 'sessionMarks' | 'verifyNotes',
  candidates: Candidate[],
  filter?: (name: string) => boolean,
): void {
  for (const name of safeReaddir(dir)) {
    if (filter && !filter(name)) continue;
    const full = join(dir, name);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    if (stat.mtimeMs < cutoffMs) {
      candidates.push({ path: full, kind: 'file', files: 1, bytes: stat.size, category });
    }
  }
}

function collectFailedHelpers(
  helpersRoot: string,
  cutoffMs: number,
  candidates: Candidate[],
): void {
  for (const variant of safeReaddir(helpersRoot)) {
    const variantDir = join(helpersRoot, variant);
    for (const name of safeReaddir(variantDir)) {
      if (!name.startsWith('failed-')) continue;
      const full = join(variantDir, name);
      const stat = lstatSync(full, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      if (stat.mtimeMs < cutoffMs) {
        const size = measureTree(full);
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
      join(places.state, 'observation'),
      cutoffMs,
      candidates,
      keptByCategory.observationJournals,
    );
    collectFlatFiles(places.sessionMarks, cutoffMs, 'sessionMarks', candidates, (name) =>
      name.endsWith('.json'),
    );
    collectFlatFiles(join(verify.root, 'criteria'), cutoffMs, 'verifyNotes', candidates);
    collectFlatFiles(join(verify.root, 'ended'), cutoffMs, 'verifyNotes', candidates);
    collectFailedHelpers(join(places.root, 'helpers'), cutoffMs, candidates);

    const evidence = measureTree(verify.evidence);
    keptByCategory.verifyEvidence = evidence;
    const results = measureTree(verify.results);
    const verifyJournal = measureTree(verify.journal);
    keptByCategory.verifyResults = {
      files: results.files + verifyJournal.files,
      bytes: results.bytes + verifyJournal.bytes,
    };
    keptByCategory.routerResults = measureTree(places.routerResults);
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
        const stat = lstatSync(item.path, { throwIfNoEntry: false });
        if (!stat || stat.isSymbolicLink()) continue;
        if (item.kind === 'file' && stat.isFile()) {
          unlinkSync(item.path);
          removed.files += item.files;
          removed.bytes += item.bytes;
        } else if (item.kind === 'dir' && stat.isDirectory()) {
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
