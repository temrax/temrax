// The composition (REQ-GATE-001, -008, -016, REQ-CORE-012): it reads every input of a judgement
// from Git and the stores, judges, writes the decision record and answers. The caller passes the
// router's view of a pair and the stack adapter in, so the gate imports neither the router nor an
// adapter. Every unknown keeps the gate closed: as a reason in a recorded block, or as a refusal
// that writes nothing. `docs/design/gate.md` is the note.
import { dropLive } from '@temrax/core';
import type { EffectiveConfig } from '@temrax/core/config';
import {
  ConfigRefusal,
  mergeGovernanceSettings,
  operationSettings,
  reviewSettings,
} from '@temrax/core/config';
import type { EvidenceStore, StackAdapter } from '@temrax/core/evidence';
import { GovernanceStoreRefusal } from '@temrax/core/governance-store';
import { readProfileStanding, readRoleResults, readVerdicts } from '@temrax/review';
import {
  canonicalGovernanceText,
  GovernanceRecordRefusal,
  parseGovernanceRecord,
  type GateDecision,
  type RoleResult,
  type Verdict,
} from '@temrax/schema/governance';
import {
  baseConfiguration,
  criteriaDigest,
  readCriteria,
  changedPaths,
  selectCommands,
  versionChange,
  usesRepositoryHead,
  gitGovernanceStore,
  readGreenRecord,
  recheck,
  refTips,
  commitsAt,
  VerifyRefusal,
  type BaseConfiguration,
  type CheckerSource,
  type GitRepository,
} from '@temrax/verify';
import { deriveRequired } from './required.ts';
import { qaResults } from './qa.ts';
import { deliveryContract } from './contract.ts';
import { decisionRecord, diffDigest } from './decision.ts';
import { surfaceImages } from './image.ts';
import { judgeDelivery } from './judgement.ts';
import { refCollisions, snapshotRefs } from './refs.ts';
import { renderGateReport } from './report.ts';
import { serializedConfirmation } from './serialized.ts';
import { cachedViews, recordValidity, type ViewReader } from './record-validity.ts';
import type { ValidityFailure } from './validity-failure.ts';
import type {
  ContractInput,
  Judgement,
  Received,
  ReceivedAcceptance,
  SurfaceImage,
  VerifyInput,
} from './types.ts';

/** The pull request a gate judges, with the merge commit of its head onto its base. */
export interface GateSubject {
  /** The repository's name at its VCS, such as `owner/name`. */
  readonly repository: string;
  readonly pullRequest: number;
  readonly base: string;
  readonly head: string;
  /** The merge commit of `head` onto `base` (or `head` itself), full object IDs. */
  readonly merge: string;
}

/** The sources of verify's `recheck` beside the repository. */
export interface RecheckSources {
  readonly evidence: EvidenceStore;
  /** Serialization also requires the green record itself to name the locked tree. */
  readonly requiredTree?: string;
  /** The request's base before the first lock attempt. */
  readonly initialBase?: string;
  /** Absolute folder of the run journals that holds the green run's journal. */
  readonly journal: string;
  /** The trusted stack adapter, bound to the merge commit's tree. */
  readonly adapter: StackAdapter;
  readonly checkers?: readonly CheckerSource[];
}

export interface GateInput {
  readonly authors?:
    { readonly candidate: string; readonly entries: Verdict['binding']['authors'] } | undefined;
  readonly qaOrder?: ((number: number) => Promise<string | null>) | undefined;
  /** The repository holding base, head, merge commit and every store. */
  readonly git: GitRepository;
  readonly subject: GateSubject;
  /** The digest of the delivery's contract head. */
  readonly contract: string;
  /** The digest of the green record, or `null` without one. */
  readonly green: string | null;
  /** The sources of verify's recheck; `null` only without a green record, as in a queue run. */
  readonly verification: RecheckSources | null;
  /**
   * The queue run's verify input from G's judgement of V (`verifyInputOf`), in place of a green
   * record and its recheck (stage 1b); absent everywhere else.
   */
  readonly verified?: VerifyInput | null;
  /** The router's view of a pair, built under today's release rules; throws when it cannot. */
  readonly viewOf: ViewReader;
}

export type GateRefusalCode =
  | 'configuration_refused'
  | 'ref_collision'
  | 'store_refused'
  | 'verify_refused'
  | 'git_failed'
  | 'decision_unrecordable';

/**
 * A record whose validity the composition could not compute, and why, in closed fields only: the
 * step that failed (the view of the record's pair, or the changes from its base or head to the
 * subject's) and the failure's cause, class, Git command and helper failure (`ValidityFailure`).
 * No free text of the failure is kept. The judgement treats the record as `validity_unknown`; this
 * only names the cause for reports.
 */
export interface UnknownValidity extends ValidityFailure {
  readonly incompleteHistory?: true;
  /** The record's digest. */
  readonly record: string;
  /** The record's own pair. */
  readonly base: string;
  readonly head: string;
  readonly step: 'view' | 'base_changes' | 'head_changes';
}

/** The preliminary judgement's answer: the judgement of the subject, or the composition's refusal. */
export type PreliminaryJudged =
  | {
      readonly status: 'judged';
      readonly subject: {
        readonly repository: string;
        readonly pullRequest: number;
        readonly base: string;
        readonly head: string;
        readonly tree: string;
      };
      readonly judgement: Judgement;
      readonly unknownValidity: readonly UnknownValidity[];
    }
  | {
      readonly status: 'refused';
      readonly reason: {
        readonly code: GateRefusalCode;
        readonly detail: Readonly<Record<string, unknown>>;
      };
    };

export type GateAnswer =
  | {
      readonly status: 'decided';
      readonly decision: GateDecision;
      readonly digest: string;
      /** The store held this decision already. */
      readonly repeated: boolean;
      /** No record or contract ref moved between the reads and the write. */
      readonly current: boolean;
      readonly judgement: Judgement;
      readonly report: string;
      readonly review?: { readonly models: readonly string[]; readonly request: boolean };
      /** Each record whose validity is unknown, with why; the composition always names them. */
      readonly unknownValidity?: readonly UnknownValidity[];
      /** Closed recheck reason when verification was stale, so callers can guide recovery. */
      readonly recheckReason?: string;
    }
  | {
      readonly status: 'refused';
      readonly reason: {
        readonly code: GateRefusalCode;
        readonly detail: Readonly<Record<string, unknown>>;
      };
    };

class Refused extends Error {
  readonly code: GateRefusalCode;
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(code: GateRefusalCode, detail: Readonly<Record<string, unknown>> = {}) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

/** Runs `read`; verify's refusal becomes the gate's refusal `code`. */
async function reading<T>(code: GateRefusalCode, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof VerifyRefusal) throw new Refused(code, { refusal: error.code });
    throw error;
  }
}

/** A governance store's refusal as the gate's. */
async function fromStore<T>(store: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof GovernanceStoreRefusal)
      throw new Refused('store_refused', {
        store,
        code: error.reason,
        detail: { digest: error.digest, refusal: error.refusal },
      });
    throw error;
  }
}

async function readBase(git: GitRepository, base: string): Promise<BaseConfiguration> {
  try {
    return await baseConfiguration(git, base);
  } catch (error) {
    if (error instanceof ConfigRefusal)
      throw new Refused('configuration_refused', { refusal: error.code });
    if (error instanceof VerifyRefusal) throw new Refused('git_failed', { refusal: error.code });
    throw error;
  }
}

/** The green record with its mode, bound contract and recheck on the merge commit. */
async function readVerify(
  input: GateInput,
  configuration: BaseConfiguration,
  contract: ContractInput,
  onFullCommands: () => void,
): Promise<VerifyInput | null> {
  if (input.green === null) return null;
  const { git, subject, verification } = input;
  const digest = input.green;
  // A green record counts only with its recheck on the merge commit.
  if (verification === null)
    throw new Refused('verify_refused', { refusal: 'recheck_unavailable' });
  return reading('verify_refused', async () => {
    let green;
    try {
      green = await readGreenRecord(verification.evidence, digest);
    } catch (error) {
      // Stored bytes that are not UTF-8 text are no record the gate can read.
      if (error instanceof TypeError) throw new VerifyRefusal('forged_record');
      throw error;
    }
    if (green === null) return null;
    const store = { ...git, ref: configuration.settings.git.approvalRef };
    const answer = await recheck({
      repository: git,
      store,
      evidence: verification.evidence,
      journal: verification.journal,
      green: digest,
      candidate: subject.merge,
      base: subject.base,
      adapter: verification.adapter,
      ...(verification.checkers === undefined ? {} : { checkers: verification.checkers }),
    });
    const record = { digest, mode: green.mode, contract: green.binding.contract };
    if (answer.outcome === 'stale')
      return { ...record, recheck: { outcome: 'stale', reason: answer.reason } };
    if (verification.requiredTree !== undefined) {
      if (green.binding.tree !== verification.requiredTree)
        return { ...record, recheck: { outcome: 'stale', reason: 'tree_mismatch' } };
      if (contract.authorized && contract.head && contract.digest === green.binding.contract) {
        const refusal = await serializedConfirmation({
          store,
          configuration,
          subject,
          contract: contract.head,
          green: answer.green,
          adapter: verification.adapter,
          initialBase: verification.initialBase ?? subject.base,
        });
        if (refusal !== null) throw new Refused('verify_refused', refusal);
      }
    }
    if (answer.fullCommands) onFullCommands();
    return { ...record, recheck: { outcome: 'holds' } };
  });
}

/** The verdicts, role results and acceptances read concurrently with deterministic refusal order. */
async function readGovernanceInputs(input: GateInput) {
  const { git, subject } = input;
  const pull = { repository: subject.repository, pullRequest: subject.pullRequest };
  const [verdictsOutcome, resultsOutcome, acceptancesOutcome] = await Promise.allSettled([
    readVerdicts(gitGovernanceStore(git, 'verdict'), pull),
    readRoleResults(gitGovernanceStore(git, 'role-result'), pull),
    fromStore('acceptances', () => gitGovernanceStore(git, 'acceptance').list()),
  ]);
  if (verdictsOutcome.status === 'rejected') throw verdictsOutcome.reason;
  const verdicts = verdictsOutcome.value;
  if (verdicts.status !== 'read')
    throw new Refused('store_refused', {
      store: 'verdicts',
      code: verdicts.reason.code,
      detail: verdicts.reason.detail,
    });
  if (resultsOutcome.status === 'rejected') throw resultsOutcome.reason;
  const results = resultsOutcome.value;
  if (results.status !== 'read')
    throw new Refused('store_refused', {
      store: 'results',
      code: results.reason.code,
      detail: results.reason.detail,
    });
  if (acceptancesOutcome.status === 'rejected') throw acceptancesOutcome.reason;
  return {
    verdicts: verdicts.verdicts,
    results: results.results,
    acceptances: acceptancesOutcome.value,
  };
}

/** Each record with its validity against the subject and its read profile's standing. */
async function receive<R extends Verdict | RoleResult>(
  input: GateInput,
  config: EffectiveConfig,
  stored: readonly { readonly digest: string; readonly record: R }[],
  viewOf: ReturnType<typeof cachedViews>,
  unknown: UnknownValidity[],
  contract: ContractInput,
): Promise<Received<R>[]> {
  const { git, subject } = input;
  const settings = reviewSettings(config);
  const received: Received<R>[] = [];
  // Read the PR's own head once, including in the queue. A merge candidate
  // can include other work and is only used to compare the released files.
  let current: ReturnType<typeof readCriteria> | undefined;
  let incomplete = false;
  let visible = false;
  const criteriaAt = async () => {
    const reading = await (current ??= readCriteria(git, subject.base, subject.head));
    incomplete = !reading.complete;
    visible = reading.criteria.length > 0 || reading.unreadable.length > 0;
    return criteriaDigest(reading);
  };
  for (const entry of stored) {
    const { record } = entry;
    const { binding } = record;
    let validity = await recordValidity(record, subject, {
      content: {
        config,
        configAt: async (base) => (await readBase(git, base)).config,
        contract: contract.head,
        merge: subject.merge,
        ...(operationSettings(config).mode === 'single-user' ? { criteriaAt } : {}),
      },
      viewOf,
      changes: (from, to) => changedPaths(git, from, to),
    });
    // A cut cannot invalidate a matching legacy approval by itself. With a
    // visible criterion or a mismatch we cannot infer what history is missing.
    if (incomplete && (visible || validity.status !== 'effective')) {
      validity = {
        status: 'unknown',
        step: 'view',
        failure: {
          cause: 'git_read_failed',
          class: 'object_missing',
          operation: 'rev-list',
          helper: null,
        },
      };
    }
    if (validity.status === 'unknown') {
      unknown.push({
        record: entry.digest,
        base: binding.base,
        head: binding.head,
        step: validity.step,
        ...validity.failure,
        ...(incomplete ? { incompleteHistory: true as const } : {}),
      });
    }
    received.push({
      digest: entry.digest,
      record,
      validity: validity.status === 'unknown' ? { status: 'unknown' } : validity,
      standing: readProfileStanding(record.readProfile, settings),
    });
  }
  return received;
}

/**
 * Judges the pull request `input.subject` and writes the decision record. Closed by default: any
 * unknown blocks with a reason, and a technical failure refuses and writes nothing.
 */
/** What one reading of the composition's inputs judged; `judgeGate` and `judgePreliminary` share it. */
async function readAndJudge(input: GateInput) {
  const { git, subject } = input;
  // The decision rests on nothing the command found out before it.
  dropLive();
  if (input.authors && input.authors.candidate !== subject.head)
    throw new Refused('configuration_refused', { field: 'authors' });
  const configuration = await readBase(git, subject.base);
  const { config } = configuration;
  const kinds = refCollisions(config);
  if (kinds.length > 0) throw new Refused('ref_collision', { kinds });
  const refs = snapshotRefs(config);
  if (input.verification?.requiredTree !== undefined)
    refs.push(configuration.settings.git.approvalRef);
  const before = await reading('git_failed', () => refTips(git, refs));

  const contract: ContractInput = await reading('verify_refused', () =>
    deliveryContract(git, config, input.contract),
  );
  let fullCommands = false;
  const verify =
    input.verified !== undefined
      ? input.verified
      : await readVerify(input, configuration, contract, () => {
          fullCommands = true;
        });
  const { changed, tree, headTree } = await reading('git_failed', async () => {
    const [head, merge] = await commitsAt(git, [subject.head, subject.merge]);
    if (head?.commit !== subject.head) throw new Refused('git_failed', { commit: 'head' });
    if (merge?.commit !== subject.merge) throw new Refused('git_failed', { commit: 'merge' });
    const changed = await changedPaths(git, subject.base, subject.merge);
    return { changed, tree: merge.tree, headTree: head.tree };
  });

  const {
    verdicts: rawVerdicts,
    results: rawResults,
    acceptances: stored,
  } = await readGovernanceInputs(input);
  const acceptances: ReceivedAcceptance[] = stored.filter(
    (entry) => entry.record.repository === subject.repository,
  );
  const views = cachedViews(input.viewOf, config);
  const unknownValidity: UnknownValidity[] = [];
  const verdicts = await receive<Verdict>(
    input,
    config,
    rawVerdicts,
    views,
    unknownValidity,
    contract,
  );
  // Only the role paths narrow. Verification, stage checks and the decision keep the actual tree.
  const rolePaths =
    subject.repository === 'temrax/temrax' &&
    usesRepositoryHead(config, input.contract) &&
    changed.includes('packages/cli/package.json') &&
    (await versionChange(git, subject.base, subject.merge))
      ? []
      : changed;
  const requiredQa = deriveRequired({
    config,
    changed: rolePaths,
    contract: null,
  }).assignments.filter((item) => item.qa);
  const isQa = ({ record }: { record: RoleResult }) =>
    record.operation === 'qa' &&
    requiredQa.some((item) => item.role === record.binding.assignment.role);
  const results = await receive<RoleResult>(
    input,
    config,
    rawResults.filter((entry) => !isQa(entry)),
    views,
    unknownValidity,
    contract,
  );
  let qaOrderUnreadable = false;
  if (requiredQa.length) {
    const order = await input.qaOrder?.(subject.pullRequest).catch(() => null);
    if (!order) qaOrderUnreadable = true;
    else results.push(...(await qaResults(git, subject, config, order, rawResults.filter(isQa))));
  }

  const usable =
    contract.authorized && contract.head !== null && contract.head.schemaVersion === 2
      ? contract.head
      : null;
  const images: SurfaceImage[] =
    usable === null
      ? []
      : await reading('git_failed', () => surfaceImages(git, subject.merge, usable.surfaces));

  const judged = {
    repository: subject.repository,
    pullRequest: subject.pullRequest,
    base: subject.base,
    head: subject.head,
    tree,
  };
  const judgement = judgeDelivery(
    {
      subject: judged,
      authors: input.authors?.entries,
      qaOrderUnreadable,
      changed: rolePaths,
      contract,
      verify,
      verdicts,
      results,
      acceptances,
      landing: { headTree, images },
    },
    config,
  );
  const recheckReason = verify?.recheck.outcome === 'stale' ? verify.recheck.reason : undefined;
  return {
    configuration,
    refs,
    before,
    judged,
    changed,
    fullCommands,
    judgement,
    verdicts,
    unknownValidity,
    recheckReason,
  };
}

export async function judgeGate(input: GateInput): Promise<GateAnswer> {
  try {
    return await judgeAndWrite(input);
  } catch (error) {
    if (error instanceof Refused)
      return { status: 'refused', reason: { code: error.code, detail: error.detail } };
    throw error;
  }
}

/**
 * The preliminary judgement of a delivery (row M7.7a): what `judgeGate` reads, through the same
 * reading step, judged without a green record, and nothing written: no decision record, no store,
 * no report, no second read of the tips. A green record or recheck sources in `input` are not read:
 * the preliminary judgement never takes the host's evidence, so its verify reason is
 * `verify_missing` by construction.
 */
export async function judgePreliminary(input: GateInput): Promise<PreliminaryJudged> {
  try {
    const { judged, judgement, unknownValidity } = await readAndJudge({
      ...input,
      green: null,
      verification: null,
      verified: undefined,
    });
    return { status: 'judged', subject: judged, judgement, unknownValidity };
  } catch (error) {
    if (error instanceof Refused)
      return { status: 'refused', reason: { code: error.code, detail: error.detail } };
    throw error;
  }
}

// Only the verdicts selected by the judgement may speak for this delivery.
// Neither the reviewer labels nor this summary change the stored decision.
function countedReview(judgement: Judgement, verdicts: readonly Received<Verdict>[]) {
  const selected = new Set(judgement.counted.verdicts);
  if (!selected.size) return undefined;
  const byRole = new Map(
    verdicts
      .filter(({ digest }) => selected.has(digest))
      .map((entry) => [entry.record.binding.assignment.role, entry] as const),
  );
  const roles = judgement.required.assignments.filter((assignment) => assignment.qa !== 'only');
  const counted = roles.flatMap(({ role }) => byRole.get(role) ?? []);
  return {
    models: counted.map(({ record }) => record.profile.used.model),
    request:
      counted.length === roles.length &&
      counted.length === selected.size &&
      counted.every(({ validity }) => validity.status === 'effective' && validity.request === true),
  };
}

async function judgeAndWrite(input: GateInput): Promise<GateAnswer> {
  const { git } = input;
  const {
    configuration,
    refs,
    before,
    judged,
    changed,
    fullCommands,
    judgement,
    verdicts,
    unknownValidity,
    recheckReason,
  } = await readAndJudge(input);
  const { config } = configuration;
  const built = decisionRecord({
    judgement,
    effectLevel: mergeGovernanceSettings(config).gate.effectLevel,
    subject: judged,
    inputs: {
      contract: input.contract,
      configuration: configuration.digest,
      diff: diffDigest(changed),
    },
  });
  // Nothing is cut or widened: a decision the reader refuses is not written.
  let decision: GateDecision;
  try {
    const parsed = parseGovernanceRecord(canonicalGovernanceText(built), 'gate-decision');
    if (parsed.schemaVersion !== 1) throw new GovernanceRecordRefusal('invalid_document');
    decision = parsed;
  } catch (error) {
    if (error instanceof GovernanceRecordRefusal)
      throw new Refused('decision_unrecordable', { refusal: error.code });
    throw error;
  }
  const added = await fromStore('decisions', () =>
    gitGovernanceStore(git, 'gate-decision').add(decision),
  );
  let current: boolean;
  try {
    const after = await refTips(git, refs);
    current = after.length === before.length && after.every((line, i) => line === before[i]);
  } catch (error) {
    if (!(error instanceof VerifyRefusal)) throw error;
    current = false;
  }
  const review =
    operationSettings(config).mode === 'single-user'
      ? countedReview(judgement, verdicts)
      : undefined;
  return {
    status: 'decided',
    decision,
    ...(review && { review }),
    digest: added.digest,
    repeated: added.repeated,
    current,
    judgement,
    report: renderGateReport(
      decision,
      added.digest,
      selectCommands(configuration.settings.stack, fullCommands ? null : changed).skipped,
    ),
    unknownValidity,
    ...(recheckReason === undefined ? {} : { recheckReason }),
  };
}
