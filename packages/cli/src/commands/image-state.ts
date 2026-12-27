import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { readImageAnswer, type ImageDecision } from '@temrax/router';
import { parseResult, type Result } from '@temrax/schema';
import { readRouterJobRecord } from '@temrax/schema/router-job-record';
import { placesOf } from '../places.ts';
import { namesProject, PROJECT_FILE } from '../project-identity.ts';
import { sha256 } from '../qa-order.ts';
import type { Keeper } from '../route-output.ts';
import { batchDigest, batchInput, type Batch } from './image-reports.ts';

export const MAX_FAILED_IMAGE_ATTEMPTS = 2;

export interface ImageAnswerMeta {
  readonly model: string;
  readonly effort: string;
  readonly channel: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number } | null;
  readonly apiEquivalentCostUsd: number | null;
  readonly amountPaidUsd: number | null;
}

export interface VerifiedAttempt {
  readonly job: string;
  readonly passed: boolean;
  readonly decisions: ImageDecision[];
  readonly answer: ImageAnswerMeta | null;
}

export interface BatchJudgement {
  readonly passed: boolean;
  readonly exhausted: boolean;
  readonly job: string;
  readonly decisions: ImageDecision[];
  readonly answer: ImageAnswerMeta | null;
  readonly attempts: readonly VerifiedAttempt[];
}

export function attemptSummary(result: Result): ImageAnswerMeta | null {
  const attempt = result.attempts.at(-1);
  if (!attempt) return null;
  return {
    model: attempt.model,
    effort: attempt.effort,
    channel: attempt.channel,
    usage: attempt.usage
      ? { inputTokens: attempt.usage.inputTokens, outputTokens: attempt.usage.outputTokens }
      : null,
    apiEquivalentCostUsd: attempt.apiEquivalentCostUsd,
    amountPaidUsd: attempt.amountPaidUsd,
  };
}

function write(file: string, value: unknown) {
  const folder = dirname(file);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temp = join(folder, randomUUID());
  writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  renameSync(temp, file);
}

function read(file: string, limit = 4 * 1024 * 1024) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > limit || stat.nlink !== 1)
    throw new Error('Invalid image evidence');
  return readFileSync(file, 'utf8');
}

export interface Saved extends Batch {
  base: string;
  head: string;
  green: string;
}

interface StoredAttempt {
  readonly job: string;
  readonly decisions: ImageDecision[];
}

interface StoredReceipt {
  readonly head: string | null;
  readonly attempts: StoredAttempt[];
}

const UUID = /^[a-f0-9-]{36}$/u;
const COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const COMMIT_JSON = /^([a-f0-9]{40}|[a-f0-9]{64})\.json$/u;
const ANSWER_FILE = /^([a-f0-9]{64})\.answer$/u;

function readSaved(file: string, expectedHead?: string, green?: string): Saved | null {
  try {
    const parsed = JSON.parse(read(file, 64 * 1024 * 1024));
    const { value, hash } = parsed ?? {};
    if (
      !value ||
      (expectedHead && value.head !== expectedHead) ||
      (green && green !== value.green) ||
      !COMMIT_ID.test(value.base) ||
      !COMMIT_ID.test(value.head) ||
      !Array.isArray(value.requests) ||
      !Array.isArray(value.pictures) ||
      hash !== sha256(JSON.stringify(value))
    )
      return null;
    return value as Saved;
  } catch {
    return null;
  }
}

function readReceipt(file: string): StoredReceipt {
  try {
    const parsed = JSON.parse(read(file)) as Record<string, unknown>;
    const head =
      typeof parsed.head === 'string' && COMMIT_ID.test(parsed.head) ? parsed.head : null;
    if (Array.isArray(parsed.attempts))
      return {
        head,
        attempts: parsed.attempts.filter(
          (entry): entry is StoredAttempt =>
            Boolean(entry) &&
            typeof entry === 'object' &&
            typeof (entry as StoredAttempt).job === 'string' &&
            Array.isArray((entry as StoredAttempt).decisions),
        ),
      };
    if (typeof parsed.job === 'string' && Array.isArray(parsed.decisions))
      return {
        head,
        attempts: [{ job: parsed.job, decisions: parsed.decisions as ImageDecision[] }],
      };
    return { head, attempts: [] };
  } catch {
    return { head: null, attempts: [] };
  }
}

function verifyJob(
  job: string,
  batch: Saved,
  input: ReturnType<typeof batchInput>,
  passed: boolean,
  keeper: Keeper,
): ImageAnswerMeta | null {
  try {
    const resultFolder = join(placesOf(keeper.host.home).routerResults, job);
    if (!namesProject(read(join(resultFolder, PROJECT_FILE), 1024), keeper.project)) return null;
    const raw = read(join(resultFolder, 'result.json'));
    const result = parseResult(raw);
    const kept = readRouterJobRecord(read(join(resultFolder, 'job-record.json')));
    const record = kept.schemaVersion === 3 ? kept.record : kept;
    if (
      record.result !== sha256(raw) ||
      record.job !== job ||
      result.job !== job ||
      result.status !== 'finished' ||
      result.operation !== 'role' ||
      result.binding.base !== batch.base ||
      result.binding.candidate !== batch.head ||
      result.binding.requestSha256 !== sha256(input.prompt) ||
      JSON.stringify(result.binding.attachments) !== JSON.stringify(input.digests) ||
      passed !== (result.reportState === 'finished')
    )
      return null;
    return attemptSummary(result);
  } catch {
    return null;
  }
}

// The snapshot covers one checkout and its latest successful verification. A reused green
// digest without the matching snapshot has to go through the command runner again.
export function imageStore(state: string, repository: string, head: string) {
  const folder = join(state, 'verify', 'images', sha256(realpathSync.native(repository)));
  const file = join(folder, head + '.json');
  function invalidate() {
    write(file, null);
  }
  function save(base: string, green: string, batch: Batch) {
    const value = { base, head, green, ...batch };
    write(file, { value, hash: sha256(JSON.stringify(value)) });
  }
  function current(green?: string): Saved | null {
    return readSaved(file, head, green);
  }
  // The test run may repeat. Its digest identifies the snapshot, not the judgement.
  const receipt = (batch: Saved) => join(folder, batchDigest(batch) + '.answer');
  function remember(batch: Saved, job: string, decisions: ImageDecision[] | null) {
    // Blocked or malformed jobs carry no decisions and do not consume the allowed retry.
    if (!decisions || !UUID.test(job)) return;
    const path = receipt(batch);
    const previous = readReceipt(path).attempts.filter((entry) => entry.job !== job);
    write(path, { head: batch.head, attempts: [...previous, { job, decisions }] });
  }
  function answer(
    batch: Saved,
    input: ReturnType<typeof batchInput>,
    keeper: Keeper,
  ): BatchJudgement | null {
    const stored = readReceipt(receipt(batch)).attempts;
    if (!stored.length) return null;
    const seen = new Set<string>();
    const attempts: VerifiedAttempt[] = [];
    let failures = 0;
    let passed = false;
    for (const entry of stored) {
      if (!UUID.test(entry.job) || seen.has(entry.job)) continue;
      const decisions = readImageAnswer(JSON.stringify(entry.decisions), input.expectations.length);
      if (!decisions) continue;
      seen.add(entry.job);
      const ok = decisions.every((d) => d.decision === 'yes');
      const meta = verifyJob(entry.job, batch, input, ok, keeper);
      if (ok) {
        // A passing judgement counts only with intact evidence and at most one prior failure.
        if (!meta || failures >= MAX_FAILED_IMAGE_ATTEMPTS) continue;
        attempts.push({ job: entry.job, passed: true, decisions, answer: meta });
        passed = true;
        break;
      }
      failures += 1;
      attempts.push({ job: entry.job, passed: false, decisions, answer: meta });
      if (failures >= MAX_FAILED_IMAGE_ATTEMPTS) break;
    }
    const latest = attempts.at(-1);
    if (!latest) return null;
    return {
      passed,
      exhausted: !passed && failures >= MAX_FAILED_IMAGE_ATTEMPTS,
      job: latest.job,
      decisions: latest.decisions,
      answer: latest.answer,
      attempts,
    };
  }
  async function prune(commitExists: (commit: string) => Promise<boolean>) {
    let entries: string[];
    try {
      entries = readdirSync(folder);
    } catch {
      return;
    }
    const known = new Map<string, boolean>();
    const exists = async (commit: string) => {
      if (commit === head) return true;
      const cached = known.get(commit);
      if (cached !== undefined) return cached;
      const present = await commitExists(commit).catch(() => true);
      known.set(commit, present);
      return present;
    };
    const activeDigests = new Set<string>();
    for (const name of entries) {
      const match = COMMIT_JSON.exec(name);
      if (!match) continue;
      const commit = match[1]!;
      const path = join(folder, name);
      const saved = readSaved(path, commit);
      if (commit === head) {
        if (saved) activeDigests.add(batchDigest(saved));
        continue;
      }
      if (!saved || !(await exists(commit))) {
        try {
          unlinkSync(path);
        } catch {
          /* Best-effort cleanup of gone commits. */
        }
        continue;
      }
      activeDigests.add(batchDigest(saved));
    }
    for (const name of entries) {
      const match = ANSWER_FILE.exec(name);
      if (!match) continue;
      const digest = match[1]!;
      const path = join(folder, name);
      if (activeDigests.has(digest)) continue;
      const { head: receiptHead } = readReceipt(path);
      if (receiptHead !== null && (await exists(receiptHead))) continue;
      try {
        unlinkSync(path);
      } catch {
        /* Best-effort cleanup of orphaned receipts. */
      }
    }
  }
  return { save, current, remember, answer, invalidate, prune };
}
