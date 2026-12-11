// The composition (REQ-GATE-001, -008, -016, REQ-CORE-012): it reads every input of a judgement
// from Git and the stores, judges, writes the decision record and answers. The caller passes the
// router's view of a pair and the stack adapter in, so the gate imports neither the router nor an
// adapter. Every unknown keeps the gate closed: as a reason in a recorded block, or as a refusal
// that writes nothing. `docs/design/gate.md` is the note.
import type { EffectiveConfig } from '@temrax/core/config';
import { ConfigRefusal, mergeGovernanceSettings, reviewSettings } from '@temrax/core/config';
import type { EvidenceStore, StackAdapter } from '@temrax/core/evidence';
import { GovernanceStoreRefusal } from '@temrax/core/governance-store';
import {
  readProfileStanding,
  readRoleResults,
  readVerdicts,
  verdictValidity,
} from '@temrax/review';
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
  changedPaths,
  gitGovernanceStore,
  readGreenRecord,
  recheck,
  refTips,
  resolveCommit,
  treeOf,
  VerifyRefusal,
  type BaseConfiguration,
  type CheckerSource,
  type GitRepository,
} from '@temrax/verify';
import { deliveryContract } from './contract.ts';
import { decisionRecord, diffDigest } from './decision.ts';
import { surfaceImages } from './image.ts';
import { judgeDelivery } from './judgement.ts';
import { refCollisions, snapshotRefs } from './refs.ts';
import { renderGateReport } from './report.ts';
import { failureOf, type ValidityFailure } from './validity-failure.ts';
import type {
  ContractInput,
  GateValidity,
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
  /** Absolute folder of the run journals that holds the green run's journal. */
  readonly journal: string;
  /** The trusted stack adapter, bound to the merge commit's tree. */
  readonly adapter: StackAdapter;
  readonly checkers?: readonly CheckerSource[];
}

/** The router's view of a pair: its hash and the released paths on either side, sorted. */
export interface PairView {
  readonly sha256: string;
  readonly paths: readonly string[];
}

export interface GateInput {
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
  viewOf(pair: { readonly base: string; readonly head: string }): Promise<PairView>;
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
      /** Each record whose validity is unknown, with why; the composition always names them. */
      readonly unknownValidity?: readonly UnknownValidity[];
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
async function readVerify(input: GateInput, approvalRef: string): Promise<VerifyInput | null> {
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
    const answer = await recheck({
      repository: git,
      store: { ...git, ref: approvalRef },
      evidence: verification.evidence,
      journal: verification.journal,
      green: digest,
      candidate: subject.merge,
      base: subject.base,
      adapter: verification.adapter,
      ...(verification.checkers === undefined ? {} : { checkers: verification.checkers }),
    });
    return {
      digest,
      mode: green.mode,
      contract: green.binding.contract,
      recheck:
        answer.outcome === 'holds'
          ? { outcome: 'holds' }
          : { outcome: 'stale', reason: answer.reason },
    };
  });
}

/** The verdicts and role results of the pull request; a reader's refusal refuses the gate. */
async function readReviews(input: GateInput) {
  const { git, subject } = input;
  const pull = { repository: subject.repository, pullRequest: subject.pullRequest };
  const verdicts = await readVerdicts(gitGovernanceStore(git, 'verdict'), pull);
  if (verdicts.status !== 'read')
    throw new Refused('store_refused', {
      store: 'verdicts',
      code: verdicts.reason.code,
      detail: verdicts.reason.detail,
    });
  const results = await readRoleResults(gitGovernanceStore(git, 'role-result'), pull);
  if (results.status !== 'read')
    throw new Refused('store_refused', {
      store: 'results',
      code: results.reason.code,
      detail: results.reason.detail,
    });
  return { verdicts: verdicts.verdicts, results: results.results };
}

/**
 * Each record with its validity against the subject, judged with the view of the record's own pair
 * (one view per pair), and its read profile's standing under the base configuration.
 */
async function receive<R extends Verdict | RoleResult>(
  input: GateInput,
  config: EffectiveConfig,
  stored: readonly { readonly digest: string; readonly record: R }[],
  views: Map<string, Promise<PairView>>,
  unknown: UnknownValidity[],
): Promise<Received<R>[]> {
  const { git, subject } = input;
  const settings = reviewSettings(config);
  const viewOf = (base: string, head: string) => {
    const key = `${base} ${head}`;
    let view = views.get(key);
    if (view === undefined) {
      view = Promise.resolve().then(() => input.viewOf({ base, head }));
      // Awaited by each record that needs it; a failure is that record's unknown validity.
      view.catch(() => undefined);
      views.set(key, view);
    }
    return view;
  };
  const received: Received<R>[] = [];
  for (const entry of stored) {
    const { record } = entry;
    const { binding } = record;
    let validity: GateValidity;
    let step: UnknownValidity['step'] = 'view';
    try {
      const view = await viewOf(binding.base, binding.head);
      step = 'base_changes';
      const baseChanges = await changedPaths(git, binding.base, subject.base);
      step = 'head_changes';
      const headChanges = await changedPaths(git, binding.head, subject.head);
      validity = verdictValidity(record, {
        head: subject.head,
        base: subject.base,
        view: { sha256: view.sha256, paths: [...view.paths] },
        baseChanges,
        headChanges,
      });
    } catch (error) {
      // The view of the record's pair or a Git read failed: unknown, which blocks. The cause is
      // kept for the report, never for the judgement.
      validity = { status: 'unknown' };
      unknown.push({
        record: entry.digest,
        base: binding.base,
        head: binding.head,
        step,
        ...failureOf(error),
      });
    }
    received.push({
      digest: entry.digest,
      record,
      validity,
      standing: readProfileStanding(record.readProfile, settings),
    });
  }
  return received;
}

async function commitOf(git: GitRepository, name: string, commit: string): Promise<void> {
  if ((await resolveCommit(git, commit)) !== commit)
    throw new Refused('git_failed', { commit: name });
}

/**
 * Judges the pull request `input.subject` and writes the decision record. Closed by default: any
 * unknown blocks with a reason, and a technical failure refuses and writes nothing.
 */
/** What one reading of the composition's inputs judged; `judgeGate` and `judgePreliminary` share it. */
async function readAndJudge(input: GateInput) {
  const { git, subject } = input;
  const configuration = await readBase(git, subject.base);
  const { config } = configuration;
  const kinds = refCollisions(config);
  if (kinds.length > 0) throw new Refused('ref_collision', { kinds });
  const refs = snapshotRefs(config);
  const before = await reading('git_failed', () => refTips(git, refs));

  const contract: ContractInput = await reading('verify_refused', () =>
    deliveryContract(git, config, input.contract),
  );
  const verify =
    input.verified !== undefined
      ? input.verified
      : await readVerify(input, configuration.settings.git.approvalRef);
  const { changed, tree, headTree } = await reading('git_failed', async () => {
    await commitOf(git, 'head', subject.head);
    await commitOf(git, 'merge', subject.merge);
    return {
      changed: await changedPaths(git, subject.base, subject.merge),
      tree: await treeOf(git, subject.merge),
      headTree: await treeOf(git, subject.head),
    };
  });

  const reviews = await readReviews(input);
  const stored = await fromStore('acceptances', () => gitGovernanceStore(git, 'acceptance').list());
  const acceptances: ReceivedAcceptance[] = stored.filter(
    (entry) => entry.record.repository === subject.repository,
  );
  const views = new Map<string, Promise<PairView>>();
  const unknownValidity: UnknownValidity[] = [];
  const verdicts = await receive<Verdict>(input, config, reviews.verdicts, views, unknownValidity);
  const results = await receive<RoleResult>(input, config, reviews.results, views, unknownValidity);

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
      changed,
      contract,
      verify,
      verdicts,
      results,
      acceptances,
      landing: { headTree, images },
    },
    config,
  );
  return { configuration, refs, before, judged, changed, judgement, unknownValidity };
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

async function judgeAndWrite(input: GateInput): Promise<GateAnswer> {
  const { git } = input;
  const { configuration, refs, before, judged, changed, judgement, unknownValidity } =
    await readAndJudge(input);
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
    decision = parseGovernanceRecord(canonicalGovernanceText(built), 'gate-decision');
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
  return {
    status: 'decided',
    decision,
    digest: added.digest,
    repeated: added.repeated,
    current,
    judgement,
    report: renderGateReport(decision, added.digest),
    unknownValidity,
  };
}
