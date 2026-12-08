// The merge step of `temrax gate` (REQ-GATE-001, -007, -009): it judges, publishes the decision's
// report and merges only an open decision of a required gate that is still current, through
// `Vcs.merge` bound to the base, head and tree the decision names. An observing gate never
// merges. This is the one place of the CLI that calls `Vcs.merge`; no input skips a check.
// `docs/design/gate-command.md` is the note.
import { AdapterRefusal } from '@temrax/core/vcs';
import type { MergeResult, PullRequest, RefusalReason, Vcs } from '@temrax/core/vcs';
import type { GateAnswer, GateRefusalCode } from '@temrax/gate';
import { VerifyRefusal } from '@temrax/verify';
import { EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';

/** How often an open decision that is no longer current is judged again before giving up. */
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
  readonly vcs: Pick<Vcs, 'merge' | 'report'>;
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
      readonly outcome: 'observed' | 'blocked';
      readonly exit: ExitCode;
      readonly answer: Decided;
      readonly report: ReportAnswer;
      readonly judgements: number;
    }
  | {
      readonly outcome: 'merge_refused';
      readonly exit: ExitCode;
      readonly answer: Decided;
      readonly report: ReportAnswer;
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
    const merge = await step.vcs.merge({
      id: step.pull.id,
      base: subject.base,
      head: subject.head,
      tree: subject.tree,
    });
    return { outcome: merge.outcome, exit: EXIT.passed, answer, report, merge, judgements };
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

/**
 * Judges the pull request and merges it only when the decision of this run allows it and nothing it
 * was judged from moved: the composition saw no move, and the tips read before the judgement equal
 * the tips read right before the merge. Otherwise it judges again, at most `JUDGEMENTS` times.
 */
export async function runMergeStep(step: MergeStep): Promise<MergeRun> {
  for (let judgements = 1; ; judgements += 1) {
    // Judged again, or given up after the last judgement.
    const again = (answer: Decided): MergeRun | null =>
      judgements < JUDGEMENTS
        ? null
        : { outcome: 'not_current', exit: EXIT.jobBlocked, answer, judgements };
    const before = await readTips(step);
    const answer = await step.judge();
    if (answer.status === 'refused')
      return { outcome: 'refused', exit: EXIT.jobBlocked, reason: answer.reason, judgements };
    const open = allowsMerge(answer);
    // An open decision that is not current is judged again before anything is published.
    if (open && (!answer.current || before === null)) {
      const given = again(answer);
      if (given === null) continue;
      return given;
    }
    const report = await publishReport(step, answer);
    if (report.status === 'failed')
      return { outcome: 'report_failed', exit: EXIT.jobBlocked, answer, report, judgements };
    if (answer.decision.effectLevel === 'observing')
      return { outcome: 'observed', exit: EXIT.passed, answer, report, judgements };
    if (!open) return { outcome: 'blocked', exit: EXIT.domainBlocked, answer, report, judgements };
    const after = await readTips(step);
    if (before === null || after === null || !sameTips(before, after)) {
      const given = again(answer);
      if (given === null) continue;
      return given;
    }
    return mergeDecided(step, answer, report, judgements);
  }
}
