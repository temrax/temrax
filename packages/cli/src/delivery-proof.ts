// Only deliver asks for criteria. The gate still decides whether a verified change can land.
import { createHash } from 'node:crypto';
import { lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ownerMerges, type EffectiveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import type { DeliveryProof, GateDecision } from '@temrax/schema/governance';
import {
  blobBytes,
  fileBlob,
  judgeValue,
  lineIsNew,
  localEvidenceStore,
  readCriteria,
  reportsFixedValue,
  reportsName,
  writeDeliveryProof,
  type CriteriaReading,
  type GitRepository,
  type Reported,
} from '@temrax/verify';
import { commandsOf, isCheckFormat } from './commands/settings.ts';
import { reportedInGreenRun, type StepValues } from './commands/values.ts';
import {
  criteriaStop,
  differentResults,
  proofSentence,
  type CriteriaGaps,
  type deliveryDuties,
  type Difference,
  type ProofStatus,
} from './cures.ts';
import type { Host } from './host.ts';
import { EXIT } from './outcome.ts';
import { createPrivateFolder, placesOf, realHome } from './places.ts';
import { criterionLine } from './procedure.ts';
import { verifyPlaces } from './verify-plan.ts';

type Subject = DeliveryProof['subject'];
type Result = DeliveryProof['criteria'][number];
type Branch = { readonly site: string; readonly repository: string; readonly branch: string };
type Project = {
  readonly repo: GitRepository;
  readonly config: EffectiveConfig;
  readonly base: string;
  readonly head: string;
  readonly reviewRequired?: () => Promise<boolean>;
} & Branch;

function configuredRefs(config: EffectiveConfig) {
  const { approvalRef, markerRef, contractRef } = evidenceSettings(config).git;
  const taken = [approvalRef, markerRef];
  if (contractRef !== undefined) taken.push(contractRef);
  if (config.schemaVersion !== 1) taken.push(`refs/temrax/${config.observation.namespace}`);
  return taken;
}

// Neither an amend nor a new checkout of the same branch should repeat the stop.
const topics = ['history', 'naming', 'criteria'] as const;
type Topic = (typeof topics)[number];

function reminder(host: Host, { site, repository, branch }: Branch) {
  return (operation: 'save' | 'clear' | 'seen', kind: Topic | 'second') => {
    const key = [site, repository, branch];
    if (kind !== 'criteria') key.push(kind);
    const name = createHash('sha256').update(JSON.stringify(key)).digest('hex');
    try {
      let folder = realHome(host.home);
      for (const part of ['.temrax', 'state', 'verify', 'criteria']) {
        folder = join(folder, part);
        if (operation === 'save') createPrivateFolder(folder, host.platform, host.environment);
        if (!lstatSync(folder).isDirectory()) return false;
      }
      const file = join(folder, name);
      if (operation === 'seen') return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
      if (operation === 'clear') unlinkSync(file);
      else
        writeFileSync(file, (host.now?.() ?? new Date()).toISOString(), {
          flag: 'wx',
          mode: 0o600,
        });
      return true;
    } catch {
      // An existing or unwritable note must never make a branch stop again.
      return operation === 'seen';
    }
  };
}

/** Save each new gap once, including those shown together in the same answer. */
export function claimGaps(
  gaps: CriteriaGaps,
  note: ReturnType<typeof reminder>,
): CriteriaGaps | null {
  const { tests, files, unreadable } = gaps;
  const fresh = new Set<Topic>();
  if (gaps.incomplete && note('save', 'history')) fresh.add('history');
  if (gaps.missing && note('save', 'naming')) fresh.add('naming');
  if ((tests.length || files.length || unreadable.length) && note('save', 'criteria'))
    fresh.add('criteria');
  if (!fresh.size) return null;
  // Check *after* the exclusive writes so two callers cannot both be first.
  const prior = topics.some((kind) => !fresh.has(kind) && note('seen', kind));
  if (prior && !note('save', 'second')) return null;
  const criteria = fresh.has('criteria');
  return {
    incomplete: fresh.has('history'),
    missing: fresh.has('naming'),
    tests: criteria ? tests : [],
    files: criteria ? files : [],
    unreadable: criteria ? unreadable : [],
    later: gaps.later,
  };
}

async function instructionsKnowCriteria({ repo, base }: Project) {
  const file = await fileBlob(repo, base, 'AGENTS.md');
  return file !== null && (await blobBytes(repo, file)).includes(criterionLine);
}

async function gapsBeforeTests(
  { repo, base, head }: Project,
  reading: CriteriaReading,
  missing: boolean,
  lines: ReadonlyMap<string, string>,
  reserved: ReadonlySet<string>,
  checks: ReadonlySet<string>,
): Promise<CriteriaGaps> {
  const tests: CriteriaGaps['tests'][number][] = [];
  const files: { id: string; path: string }[] = [];
  const unreadable: CriteriaGaps['unreadable'][number][] = reading.unreadable.map((item) => ({
    ...item,
    why: 'unreadable',
  }));
  for (const { id, state, reason, in: file, expected } of reading.criteria) {
    if (state === 'open' && reason === 'named_twice') {
      unreadable.push({ id, line: lines.get(id)!, why: 'named_twice' });
    } else if (state === 'asked') {
      if (reserved.has(id) && (file !== null || !checks.has(id)))
        unreadable.push({ id, line: lines.get(id)!, why: 'reserved_name' });
      else if (file !== null) {
        if (!(await lineIsNew(repo, base, head, file, expected!).catch(() => true)))
          files.push({ id, path: file });
      } else if (!checks.has(id)) {
        if (!(await reportsName(repo, head, id).catch(() => true)))
          tests.push({ id, expected: expected! });
        else if (await reportsFixedValue(repo, head, id, expected!).catch(() => false))
          tests.push({ id, expected: expected!, fixed: true });
      }
    }
  }
  return {
    missing,
    incomplete: !reading.complete,
    tests,
    files,
    unreadable,
    later: reading.criteria.some((item) => item.named === 'after'),
  };
}

function block(host: Host, fields: object) {
  host.write(
    JSON.stringify({
      command: 'deliver',
      exit: EXIT.domainBlocked,
      outcome: 'blocked',
      stage: 'criteria',
      ...fields,
    }),
  );
  return null;
}

/** The same digest can be checked for reuse and then judged. Read its evidence only once. */
function observations(host: Host, checks: ReadonlySet<string>) {
  const places = verifyPlaces(placesOf(host.home).state);
  const store = localEvidenceStore(places.evidence);
  let previous: { digest: string; steps: ReturnType<typeof reportedInGreenRun> } | undefined;
  return (digest: string) => {
    if (previous?.digest !== digest)
      previous = { digest, steps: reportedInGreenRun(store, digest, checks) };
    return previous.steps;
  };
}

export async function prepareProof(host: Host, project: Project) {
  const { repo, base, head, config } = project;
  const lines = new Map<string, string>();
  const reading = await readCriteria(repo, base, head, (id, line) => lines.set(id, line));
  const empty = !reading.criteria.length && !reading.unreadable.length && reading.none === null;
  const suggestOn = async (base: string) =>
    reading.criteria.length > 0 || (await instructionsKnowCriteria({ ...project, base }));
  const suggestRequest = await suggestOn(base);
  const missing = empty && suggestRequest;
  // Older projects without visible criteria keep the ordinary response even in a shallow clone.
  const legacy = empty && !missing;
  const stack = evidenceSettings(config).stack;
  const commands = commandsOf(stack);
  const reserved = new Set(commands.map(({ name }) => name));
  const checks = new Set(
    commands.filter(({ format }) => isCheckFormat(format)).map(({ name }) => name),
  );
  const note = reminder(host, project);
  const gaps = await gapsBeforeTests(project, reading, missing, lines, reserved, checks);
  const before = legacy ? null : claimGaps(gaps, note);
  const stop = async (gaps: CriteriaGaps, tested = false, hint?: string) =>
    block(host, { ...criteriaStop(gaps, stack, tested, await project.reviewRequired?.()), hint });
  if (before) return stop(before);
  const asked = reading.criteria.filter((item) => item.state === 'asked' && item.in === null);
  const read = asked.length ? observations(host, checks) : null;
  const pending = { repo, config, reading, reserved, note, legacy };
  return {
    suggestRequest,
    suggestOn,
    reusable: read
      ? async (digest: string) => {
          const steps = await read(digest);
          return steps !== null && steps.every((step) => step.reported !== null);
        }
      : undefined,
    async compare(green: string, verifiedHead: string, hint?: string) {
      const steps = read ? await read(green) : [];
      const { differs, results } = compareTests(asked, steps, reserved, checks);
      if (differs.length)
        return block(host, {
          reason: 'result_differs',
          differs,
          message: differentResults(differs),
          hint,
        });
      const tests = await reportingGaps(repo, verifiedHead, results);
      if (tests.length) {
        const after = claimGaps(
          {
            incomplete: false,
            missing: false,
            unreadable: [],
            files: [],
            tests,
            later: gaps.later,
          },
          note,
        );
        if (after) return stop(after, true, hint);
      }
      return (answer: Delivery) => recordProof({ ...pending, green, results }, answer);
    },
  };
}

export type PreparedProof = NonNullable<Awaited<ReturnType<typeof prepareProof>>>;

function compareTests(
  asked: CriteriaReading['criteria'],
  steps: readonly StepValues[] | null,
  reserved: ReadonlySet<string>,
  checks: ReadonlySet<string>,
) {
  const unknown: Reported = { problem: 'unreadable_values', names: [] };
  const reports = steps?.map((step) => step.reported ?? unknown) ?? [unknown];
  const unreadableStep =
    steps === null ||
    steps.some(
      (step) =>
        step.command === null &&
        (step.reported === null || step.reported.problem === 'unreadable_values'),
    );
  const noReserved = new Set<string>();
  const differs: Difference[] = [];
  const results = new Map<string, Result>();
  for (const item of asked) {
    if (checks.has(item.id)) {
      const matched =
        steps?.filter((step) => step.check === true && step.command === item.id) ?? [];
      const source = matched.length
        ? matched.map((step) => step.reported ?? unknown)
        : unreadableStep
          ? [unknown]
          : [];
      const judged = judgeValue(item, source, noReserved);
      if (judged.state === 'differs') {
        differs.push({ name: item.id, expected: item.expected!, observed: judged.observed });
      } else
        results.set(
          item.id,
          judged.state === 'proven'
            ? { ...item, state: 'proven', by: 'check', reason: null }
            : { ...item, state: 'open', by: null, reason: judged.reason },
        );
      continue;
    }
    const judged = judgeValue(item, reports, reserved);
    if (judged.state === 'differs') {
      differs.push({ name: item.id, expected: item.expected!, observed: judged.observed });
    } else
      results.set(
        item.id,
        judged.state === 'proven'
          ? { ...item, state: 'proven', by: 'test', reason: null }
          : { ...item, state: 'open', by: null, reason: judged.reason },
      );
  }
  return { differs, results };
}

// A name in a file may be silent at run time. A matching literal alone is not a measurement.
async function reportingGaps(repo: GitRepository, head: string, results: Map<string, Result>) {
  const gaps: CriteriaGaps['tests'][number][] = [];
  for (const [id, result] of results) {
    const expected = result.expected!;
    if (result.reason === 'not_reported') gaps.push({ id, expected });
    if (result.state !== 'proven' || result.by !== 'test') continue;
    const fixed = await reportsFixedValue(repo, head, id, expected).catch(() => null);
    if (fixed === false) continue;
    results.set(id, {
      ...result,
      state: 'open',
      by: null,
      reason: fixed ? 'fixed_value' : 'unreadable_values',
    });
    if (fixed) gaps.push({ id, expected, fixed });
  }
  return gaps;
}

interface Pending {
  readonly repo: GitRepository;
  readonly config: EffectiveConfig;
  readonly reading: CriteriaReading;
  readonly reserved: ReadonlySet<string>;
  readonly note: ReturnType<typeof reminder>;
  readonly legacy: boolean;
  readonly green: string;
  readonly results: ReadonlyMap<string, Result>;
}
interface Delivery {
  readonly subject: Subject;
  readonly review: DeliveryProof['review'];
  readonly models?: readonly string[];
  readonly landed: boolean;
  readonly decisionStored: boolean;
}

async function recordProof(
  pending: Pending,
  { subject, review, models, landed, decisionStored }: Delivery,
) {
  const { repo, config, reading, reserved, note, legacy, green, results } = pending;
  if (landed) {
    for (const topic of topics) note('clear', topic);
    note('clear', 'second');
  }
  const criteria = await finalResults(repo, subject, reading, results, reserved);
  const proof: DeliveryProof = {
    schemaVersion: 1,
    kind: 'delivery-proof',
    subject,
    review,
    verify: green,
    criteria,
    none: reading.none,
    unreadable: reading.unreadable.length + (reading.complete ? 0 : 1),
  };
  let stored = decisionStored;
  try {
    await writeDeliveryProof(repo, proof, configuredRefs(config));
  } catch {
    stored = false;
  }
  return proofAnswer(proof, {
    stored,
    landed,
    legacy,
    incomplete: !reading.complete,
    owner: ownerMerges(config),
    ...(models && { models }),
  });
}

async function finalResults(
  repo: GitRepository,
  subject: Subject,
  reading: CriteriaReading,
  results: ReadonlyMap<string, Result>,
  reserved: ReadonlySet<string>,
) {
  const criteria: Result[] = [];
  for (const item of reading.criteria) {
    if (item.state !== 'asked') {
      criteria.push({ ...item, state: item.state, by: null });
    } else if (item.in === null) {
      criteria.push(results.get(item.id)!);
    } else if (reserved.has(item.id)) {
      criteria.push({ ...item, state: 'open', by: null, reason: 'reserved_name' });
    } else {
      // File evidence belongs to what landed, which may include a newer main.
      const added = await lineIsNew(
        repo,
        subject.base,
        subject.tree,
        item.in,
        item.expected!,
      ).catch(() => false);
      criteria.push(
        added
          ? { ...item, state: 'proven', by: 'file', reason: null }
          : { ...item, state: 'open', by: null, reason: 'line_not_added' },
      );
    }
  }
  return criteria.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function proofAnswer(record: DeliveryProof, status: ProofStatus) {
  const { stored, landed } = status;
  const { criteria, none, unreadable, review } = record;
  const complete =
    stored &&
    !unreadable &&
    review?.request !== false &&
    criteria.some((item) => item.state === 'proven') &&
    !criteria.some((item) => item.state === 'open');
  const state = complete ? (landed ? 'verified' : 'proven') : 'open';
  return {
    proof: { state, criteria, none, unreadable },
    sentence: proofSentence(record, state, status),
    /** What this computer can say of the landing. `null`: nothing is stored for it. */
    record: stored && landed ? record : null,
  };
}

export interface DeliveryAnswer extends Record<string, unknown> {
  readonly outcome: string;
  readonly message?: string;
  readonly base: string;
  readonly head: string;
  readonly tree: string;
  readonly decision:
    | (Pick<GateDecision, 'required' | 'reasons'> & {
        readonly request?: boolean;
        readonly models?: readonly string[];
      })
    | null;
}

/** A refused gate keeps its answer and cannot leave a proof behind. */
export async function withGateProof(
  answer: DeliveryAnswer,
  finish: (delivery: Delivery) => ReturnType<typeof recordProof>,
  duties: ReturnType<typeof deliveryDuties>,
) {
  const { outcome, base, head, tree, decision, message } = answer;
  if (outcome !== 'merged' && outcome !== 'enqueued' && outcome !== 'verified') return answer;
  // The persisted decision omits qa. Only an exclusively planning role can be exempt.
  const required = decision?.required.assignments.some(
    ({ role, tags }) =>
      tags.length > 0 || duties.reviewers.includes(role) || !duties.planners.includes(role),
  );
  const { proof, sentence } = await finish({
    subject: { base, head, tree },
    review: required ? { request: decision?.request === true } : null,
    ...(required && decision?.models && { models: decision.models }),
    landed: outcome === 'merged',
    decisionStored: !!decision,
  });
  return {
    ...answer,
    ...(sentence ? { message: message ? sentence + ' ' + message : sentence } : {}),
    proof,
  };
}
