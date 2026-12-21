// Inputs of the verdict tests: a finished review job over the standard view, assigned through the
// real assignment and bound through the router's own request binding, and a verdict store in memory
// that keeps the store contract of `@temrax/core/governance-store`.
import { createHash } from 'node:crypto';
import type { EffectiveConfig } from '@temrax/core/config';
import {
  GovernanceStoreRefusal,
  type GovernanceStore,
  type StoredGovernanceRecord,
} from '@temrax/core/governance-store';
import { viewUnits, bindRequest } from '@temrax/router';
import type { JobResult, ReviewView, Switch, ViewBinding } from '@temrax/router';
import type { Result } from '@temrax/schema';
import {
  canonicalGovernanceText,
  GovernanceRecordRefusal,
  parseGovernanceRecord,
  type Verdict,
} from '@temrax/schema/governance';
import { assignReview } from '../../src/index.ts';
import type { Assigned, VerdictInput } from '../../src/index.ts';
import { claudeAuthor, configOf, diff, inputOf, view as standardView } from './world.ts';
import type { ConfigOptions } from './world.ts';

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** The review role of the tests: two GPT profiles, then a Claude profile the family rule skips. */
export function reviewConfig(options: ConfigOptions = {}): EffectiveConfig {
  return configOf({
    assignments: { review: ['sol', 'astra', 'opus'] },
    policies: { review: 'other-family' },
    ...options,
  });
}

export function assignedOver(view: ReviewView = standardView, config = reviewConfig()): Assigned {
  const assignment = assignReview(
    inputOf({
      view,
      base: view.base,
      candidate: view.candidate,
      authors: { candidate: view.candidate, entries: [claudeAuthor] },
    }),
    config,
  );
  if (assignment.status !== 'assigned') throw new Error(JSON.stringify(assignment.reason));
  return assignment;
}

/** The router's binding of a review request over the view. */
export function requestOver(view: ReviewView, assigned: Assigned): ViewBinding {
  return bindRequest(view, {
    operation: 'review',
    prompt: 'Review the candidate against the contract.',
    attachments: [
      { name: 'contract.md', text: 'The contract.' },
      { name: 'brief.md', text: 'The brief.' },
    ],
    // A withheld item cannot be required: the router would refuse the request.
    required: assigned.required.filter(
      (item) => !view.omissions.some((omission) => omission.item === item),
    ),
  }).binding;
}

export interface JobFields {
  readonly id?: string;
  readonly verdictLine?: 'VERDICT: APPROVE' | 'VERDICT: REQUEST_CHANGES';
  readonly findings?: { blocker: number; major: number; minor: number };
  readonly switches?: readonly Switch[];
}

/** A finished review job whose result is bound to the request binding. */
export function finishedJob(request: ViewBinding, fields: JobFields = {}): JobResult {
  const result = {
    schemaVersion: 1,
    job: fields.id ?? 'review-job.1',
    route: 'api-first',
    operation: 'review',
    status: 'finished',
    binding: {
      format: 'evidence-bytes-v1',
      base: request.base,
      candidate: request.candidate,
      diffSha256: diff,
      viewSha256: request.viewSha256,
      requestSha256: request.requestSha256,
      attachments: [...request.attachments],
      omissions: request.omissions.map((omission) => ({ ...omission })),
    },
    attempts: [
      {
        sentViewSha256: request.viewSha256,
        requestSha256: request.requestSha256,
        model: 'gpt-6.1-sol',
        effort: 'xhigh',
        channel: 'openai-agents-api',
        outcome: 'completed',
        usage: null,
        priceCatalog: null,
        apiEquivalentCostUsd: null,
        amountPaidUsd: null,
      },
    ],
    verdictLine: fields.verdictLine ?? 'VERDICT: APPROVE',
    findings: fields.findings ?? { blocker: 0, major: 0, minor: 1 },
  } as Result;
  return {
    result,
    text: result.status === 'finished' && 'verdictLine' in result ? result.verdictLine : null,
    workspace: null,
    probeExceptions: [],
    switches: fields.switches ?? [],
  };
}

/** A job the router refused before any call: no verdict. */
export function blockedJob(request: ViewBinding): JobResult {
  const finished = finishedJob(request).result as Extract<Result, { status: 'finished' }>;
  return {
    result: {
      schemaVersion: 1,
      job: 'review-job.1',
      route: 'api-first',
      operation: 'review',
      status: 'blocked',
      binding: finished.binding,
      attempts: [],
      cause: 'key_missing',
    },
    text: null,
    workspace: null,
    probeExceptions: [],
    switches: [],
  };
}

export interface InputFields extends Partial<Omit<VerdictInput, 'job'>> {
  readonly view?: ReviewView;
  readonly job?: JobFields;
}

/** A verdict input for round 1 of pull request 7, reviewed by `sol` without a switch. */
export function verdictInput(fields: InputFields = {}): VerdictInput {
  const view = fields.view ?? standardView;
  const assigned = fields.assigned ?? assignedOver(view);
  const request = fields.request ?? requestOver(view, assigned);
  const job = finishedJob(request, fields.job);
  return {
    content: {
      ...viewUnits(
        view,
        view.changes.map((c) => c.path),
        view.changes.map((c) => c.path),
      ),
      rules: view.rules,
      order: sha256('order'),
    },
    assigned,
    request,
    job,
    chain: fields.chain ?? { requested: 'sol', switches: job.switches },
    readProfile: fields.readProfile ?? 'strict',
    repository: fields.repository ?? 'toy-org/toy-repo',
    pullRequest: fields.pullRequest ?? 7,
    round: fields.round ?? 1,
  };
}

export interface MemoryStore extends GovernanceStore<'verdict'> {
  /** Puts a record into the store without the writer, as anyone with access to the ref could. */
  plant(record: Verdict): string;
  /** From now on every list and add throws this refusal. */
  refuse(refusal: GovernanceStoreRefusal): void;
  /** How many additions moved the store. */
  readonly moves: number;
}

/** A verdict store in memory with the contract of the Git store. */
export function memoryStore(): MemoryStore {
  const records = new Map<string, Verdict>();
  let refusal: GovernanceStoreRefusal | null = null;
  let moves = 0;
  const list = async (): Promise<StoredGovernanceRecord<'verdict'>[]> => {
    if (refusal) throw refusal;
    return [...records.keys()].sort().map((digest) => ({ digest, record: records.get(digest)! }));
  };
  const textOf = (record: Verdict) => {
    let text: string;
    try {
      text = canonicalGovernanceText(record);
    } catch {
      throw new GovernanceStoreRefusal('record_unreadable', null, 'invalid_document');
    }
    try {
      parseGovernanceRecord(text, 'verdict');
    } catch (error) {
      if (error instanceof GovernanceRecordRefusal)
        throw new GovernanceStoreRefusal('record_unreadable', sha256(text), error.code);
      throw error;
    }
    return text;
  };
  return {
    kind: 'verdict',
    list,
    async add(record, admit) {
      const text = textOf(record);
      const digest = sha256(text);
      admit?.(await list());
      const repeated = records.has(digest);
      if (!repeated) {
        records.set(digest, parseGovernanceRecord(text, 'verdict'));
        moves += 1;
      }
      return { digest, repeated };
    },
    plant(record) {
      const text = textOf(record);
      records.set(sha256(text), parseGovernanceRecord(text, 'verdict'));
      return sha256(text);
    },
    refuse(next) {
      refusal = next;
    },
    get moves() {
      return moves;
    },
  };
}
