// The merge step of `temrax gate` (REQ-GATE-001, -007, -009, -017) publishes the decision's
// report and merges only a current, open decision of a required gate. Both `Vcs.merge` and
// the current lock's publication take the base, head and tree the decision names.
// `docs/design/gate-command.md` is the note.
import { whileChanging } from '@temrax/core';
import { AdapterRefusal } from '@temrax/core/vcs';
import type {
  HandOver,
  MergeCandidate,
  MergeRequest,
  MergeResult,
  PullRequest,
  RefusalReason,
  Vcs,
  WithMergeLock,
} from '@temrax/core/vcs';
import type { GateAnswer, GateRefusalCode } from '@temrax/gate';
import { VerifyRefusal } from '@temrax/verify';
import { EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';

/** Maximum attempts, including the first judgement. */
export const JUDGEMENTS = 3;

/** Adapter refusals on the state of the request or its target: the delivery cannot land as it is. */
const LANDING_REFUSALS: ReadonlySet<RefusalReason> = new Set([
  'stale_base',
  'non_fast_forward',
  'wrong_state',
]);

/** What the merge step reads and calls; the command composes it, tests replace it. */
export interface MergeStep {
  /** The pull request as the adapter held it when the run began. */
  readonly pull: PullRequest;
  readonly vcs: Pick<Vcs, 'report'> & {
    merge(request: MergeRequest): Promise<MergeResult | HandOver>;
  };
  /** The tips of the record and contract refs a decision is judged from. */
  tips(): Promise<readonly string[]>;
  /** One judgement of the pull request, written as a decision record. */
  judge(): Promise<GateAnswer>;
}

type Decided = Extract<GateAnswer, { status: 'decided' }>;

export type ReportAnswer =
  | { readonly status: 'reported' | 'repeated' }
  | { readonly status: 'failed'; readonly reason: RefusalReason };

/** The answer of the merge step; `exit` follows the exit codes of every command. */
export type MergeRun =
  | {
      readonly outcome: 'merged' | 'enqueued';
      readonly exit: ExitCode;
      readonly answer: Decided;
      readonly report: ReportAnswer;
      readonly merge: MergeResult;
      readonly judgements: number;
    }
  | {
      /** The decision allows the merge, and the rules of the branch leave it to the platform. */
      readonly outcome: 'verified';
      readonly exit: ExitCode;
      readonly answer: Decided;
      readonly report: ReportAnswer;
      readonly merge: HandOver;
      readonly judgements: number;
    }
  | {
      readonly outcome: 'observed' | 'blocked';
      readonly exit: ExitCode;
      readonly answer: Decided;
      readonly report: ReportAnswer;
      readonly judgements: number;
    }
  | {
      readonly outcome: 'merge_refused';
      readonly exit: ExitCode;
      /** Absent for a refusal before judgement, for example a held lock. */
      readonly answer?: Decided;
      readonly report?: ReportAnswer;
      readonly reason: RefusalReason;
      readonly judgements: number;
    }
  | {
      readonly outcome: 'report_failed';
      readonly exit: ExitCode;
      readonly answer: Decided;
      readonly report: ReportAnswer;
      readonly judgements: number;
    }
  | {
      readonly outcome: 'not_current';
      readonly exit: ExitCode;
      readonly answer: Decided;
      readonly judgements: number;
    }
  | {
      readonly outcome: 'refused';
      readonly exit: ExitCode;
      readonly reason: {
        readonly code: GateRefusalCode;
        readonly detail: Readonly<Record<string, unknown>>;
      };
      readonly judgements: number;
    };

/** Whether the decision lets the delivery merge: a required gate that decided `merge`. */
export function allowsMerge(answer: Decided): boolean {
  return answer.decision.effectLevel === 'required' && answer.decision.decision === 'merge';
}

const sameTips = (before: readonly string[], after: readonly string[]) =>
  before.length === after.length && before.every((line, index) => line === after[index]);

/** The tips, or `null` when Git could not list them: then nothing is current. */
async function readTips(step: MergeStep): Promise<readonly string[] | null> {
  try {
    return await step.tips();
  } catch (error) {
    if (error instanceof VerifyRefusal) return null;
    throw error;
  }
}

/** Publishes the decision's report on the pull request; a refusal is named, never thrown. */
async function publishReport(step: MergeStep, answer: Decided): Promise<ReportAnswer> {
  try {
    const receipt = await step.vcs.report(step.pull.id, {
      head: answer.decision.subject.head,
      record: answer.digest,
      body: answer.report,
    });
    return { status: receipt.repeated ? 'repeated' : 'reported' };
  } catch (error) {
    if (error instanceof AdapterRefusal) return { status: 'failed', reason: error.reason };
    throw error;
  }
}

/** Merges exactly the states the decision names. */
async function mergeDecided(
  step: MergeStep,
  answer: Decided,
  report: ReportAnswer,
  judgements: number,
): Promise<MergeRun> {
  const { subject } = answer.decision;
  try {
    if (subject.pullRequest !== step.pull.id) throw new AdapterRefusal('invalid_input');
    const merge = await whileChanging(() =>
      step.vcs.merge({
        id: step.pull.id,
        base: subject.base,
        head: subject.head,
        tree: subject.tree,
      }),
    );
    const run = { exit: EXIT.passed, answer, report, judgements };
    return merge.outcome === 'verified'
      ? { outcome: merge.outcome, merge, ...run }
      : { outcome: merge.outcome, merge, ...run };
  } catch (error) {
    if (!(error instanceof AdapterRefusal)) throw error;
    return {
      outcome: 'merge_refused',
      exit: LANDING_REFUSALS.has(error.reason) ? EXIT.domainBlocked : EXIT.jobBlocked,
      answer,
      report,
      reason: error.reason,
      judgements,
    };
  }
}

/** One judgement, including the record tips on both sides of it and the final publication. */
async function judgeOnce(step: MergeStep, judgements: number): Promise<MergeRun> {
  const before = await readTips(step);
  const answer = await step.judge();
  if (answer.status === 'refused')
    return { outcome: 'refused', exit: EXIT.jobBlocked, reason: answer.reason, judgements };
  const open = allowsMerge(answer);
  // An open decision that is not current is judged again before anything is published.
  if (open && (!answer.current || before === null)) {
    return { outcome: 'not_current', exit: EXIT.jobBlocked, answer, judgements };
  }
  const report = await publishReport(step, answer);
  if (report.status === 'failed')
    return { outcome: 'report_failed', exit: EXIT.jobBlocked, answer, report, judgements };
  if (answer.decision.effectLevel === 'observing')
    return { outcome: 'observed', exit: EXIT.passed, answer, report, judgements };
  if (!open) return { outcome: 'blocked', exit: EXIT.domainBlocked, answer, report, judgements };
  const after = await readTips(step);
  if (before === null || after === null || !sameTips(before, after)) {
    return { outcome: 'not_current', exit: EXIT.jobBlocked, answer, judgements };
  }
  return mergeDecided(step, answer, report, judgements);
}

export async function runMergeStep(step: MergeStep): Promise<MergeRun> {
  for (let count = 1; ; count++) {
    const result = await judgeOnce(step, count);
    if (result.outcome !== 'not_current' || count === JUDGEMENTS) return result;
  }
}

interface SerializedStep {
  readonly pull: PullRequest;
  readonly vcs: Pick<Vcs, 'read' | 'report'>;
  readonly withMergeLock: WithMergeLock;
  prepare(candidate: MergeCandidate): Promise<Pick<MergeStep, 'tips' | 'judge'>>;
}

function invalidated(result: MergeRun): boolean {
  if (result.outcome === 'not_current') return true;
  // A moved head may be noticed on the report, before the conditional update.
  if (result.outcome === 'report_failed')
    return (
      result.report.status === 'failed' &&
      (result.report.reason === 'head_mismatch' || result.report.reason === 'concurrent_edit')
    );
  return (
    result.outcome === 'merge_refused' &&
    ['base_mismatch', 'stale_base', 'head_mismatch', 'concurrent_edit', 'lock_lost'].includes(
      result.reason,
    )
  );
}

/** Every retry reads the request again and gets a new lock. Tip and lock retries share one budget. */
export async function runSerializedStep(step: SerializedStep): Promise<{
  readonly pull: PullRequest;
  readonly tree: string | null;
  readonly result: MergeRun;
}> {
  let pull = step.pull;
  let judgements = 0;
  for (let attempt = 1; ; attempt++) {
    let tree: string | null = null;
    let result: MergeRun;
    try {
      if (attempt > 1) pull = await step.vcs.read(step.pull.id);
      const strategy = pull.base === pull.head ? 'fast-forward' : 'merge-commit';
      result = await step.withMergeLock(pull, strategy, async (locked) => {
        tree = locked.candidate.tree;
        const prepared = await step.prepare(locked.candidate);
        judgements++;
        return judgeOnce(
          {
            ...prepared,
            pull,
            vcs: {
              report: (id, report) => step.vcs.report(id, report),
              merge: (decision) => locked.publish(decision),
            },
          },
          judgements,
        );
      });
    } catch (error) {
      if (!(error instanceof AdapterRefusal)) throw error;
      result = {
        outcome: 'merge_refused',
        reason: error.reason,
        exit: LANDING_REFUSALS.has(error.reason) ? EXIT.domainBlocked : EXIT.jobBlocked,
        judgements,
      };
    }
    if (attempt === JUDGEMENTS || !invalidated(result)) return { pull, tree, result };
  }
}
