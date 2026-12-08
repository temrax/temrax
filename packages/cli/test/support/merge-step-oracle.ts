// The oracle of the merge step of `temrax gate`, written from `docs/design/gate-command.md` (steps 3
// to 7 of `temrax gate`, the exit codes and the outcomes) only, never from the implementation. It
// is pure: from a scenario it answers what the note says must happen.
//
// The steps it follows, each a sentence of the note:
// - 3: "The tips of `snapshotRefs` are read (T0). Then `judgeGate` runs ... A tips read that fails
//   does not stop the run: it counts as tips that moved, so it never lets a merge through."
// - 4: "An open decision is a decision `merge` of a required gate. When the answer is open but not
//   `current`, or T0 could not be read, the decision is judged again before anything is
//   published." A failed T0 counts as moved tips (step 3), and moved tips matter only for an open
//   decision (step 6), so the oracle judges again on a failed T0 only for an open decision; a
//   decision that is not open ends the run at step 5.
// - 5: "Otherwise the decision's report (`renderGateReport`) is published through `Vcs.report`, in
//   every mode. If the adapter refuses the report, the command exits 2 with `report_failed` and
//   nothing merges. A decision that is not open ends the run here: `block` exits 1, an observing
//   decision exits 0."
// - 6: "For an open decision the tips are read again right before the merge. When they differ from
//   T0, or cannot be read, the decision is judged again; its report stays published. When they
//   equal T0, the command calls `Vcs.merge` with the base, head and tree of the decision record."
// - 7: "A run judges at most three times. When the third judgement does not reach the merge, the
//   command exits 2 with `not_current`; that line carries the last decision and no report status."
// - The exit table: 0 merged or enqueued; 1 a merge refusal on the request or its target
//   (`stale_base`, `non_fast_forward`, `wrong_state`); 2 a refused composition ("its code and
//   detail; nothing written"), `not_current`, `report_failed` and any other adapter refusal.
import type { MergeRequest, RefusalReason } from '@temrax/core/vcs';

/** "A run judges at most three times." */
export const MOST_JUDGEMENTS = 3;

/** A decided answer's decision; `merge` and `block` are of a `required` gate, the others observing. */
export type Decision = 'merge' | 'block' | 'would-merge' | 'would-block';

export const effectLevelOf = (decision: Decision): 'required' | 'observing' =>
  decision === 'merge' || decision === 'block' ? 'required' : 'observing';

/** What the composition answers for one judgement. */
export type AnswerSpec =
  | { readonly status: 'refused' }
  | { readonly status: 'decided'; readonly decision: Decision; readonly current: boolean };

/**
 * The tips of the record and contract refs around one judgement:
 * - `steady`: the tips read right before a merge equal the tips read before the judgement (T0);
 * - `moved`: a ref moves once the judgement has answered, so a read right before the merge differs
 *   from T0, and the next judgement's T0 sees the moved state;
 * - `unreadable-before`: the read before this judgement fails (the first judgement only; for a later
 *   one that is `unreadable-after` of the judgement before);
 * - `unreadable-after`: every read after this judgement has answered fails, up to the next judgement.
 */
export type TipsSpec = 'steady' | 'moved' | 'unreadable-before' | 'unreadable-after';

export interface JudgementSpec {
  readonly answer: AnswerSpec;
  readonly tips: TipsSpec;
}

/** The adapter's answer to every report of the scenario. */
export type ReportSpec =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'repeated' }
  | { readonly kind: 'refused'; readonly reason: RefusalReason };

/** The adapter's answer to a merge. */
export type MergeSpec =
  | { readonly kind: 'merged' }
  | { readonly kind: 'enqueued' }
  | { readonly kind: 'refused'; readonly reason: RefusalReason };

/** The decision record's subject: every decided answer of a scenario is about it. */
export interface ScenarioSubject {
  readonly pullRequest: number;
  readonly base: string;
  readonly head: string;
  readonly tree: string;
}

export interface Scenario {
  readonly subject: ScenarioSubject;
  /** The composition's answers in the order of the judgements; a run may use fewer. */
  readonly judgements: readonly JudgementSpec[];
  readonly report: ReportSpec;
  readonly merge: MergeSpec;
}

export type Outcome =
  | 'merged'
  | 'enqueued'
  | 'observed'
  | 'blocked'
  | 'merge_refused'
  | 'refused'
  | 'not_current'
  | 'report_failed';

/** The report status a run carries for the decision it ends on. */
export type ReportStatus =
  | { readonly status: 'reported' | 'repeated' }
  | { readonly status: 'failed'; readonly reason: RefusalReason };

export interface Expected {
  readonly outcome: Outcome;
  readonly exit: 0 | 1 | 2;
  /** How often the composition judges. */
  readonly judgements: number;
  /** The judgements (counted from 1) whose report is offered to the adapter, in order. */
  readonly reports: readonly number[];
  /** The request `Vcs.merge` is called with once, or `null` when it is not called. */
  readonly merge: MergeRequest | null;
  /** The judgement whose answer the run ends on. */
  readonly final: number;
  /** The report status the run carries, or `null` when it carries none. */
  readonly report: ReportStatus | null;
}

/** The oracle needs an answer for a judgement the scenario does not hold. */
export class ScenarioTooShort extends Error {
  readonly judgement: number;

  constructor(judgement: number) {
    super(`the scenario answers no judgement ${judgement}`);
    this.name = 'ScenarioTooShort';
    this.judgement = judgement;
  }
}

/** "on the request or its target": the merge refusals of exit 1. */
const TARGET_REFUSALS: readonly RefusalReason[] = ['stale_base', 'non_fast_forward', 'wrong_state'];

/** Whether the tips read before judgement `n` (T0) fails. */
function t0Fails(scenario: Scenario, n: number): boolean {
  return n === 1
    ? scenario.judgements[0]?.tips === 'unreadable-before'
    : scenario.judgements[n - 2]?.tips === 'unreadable-after';
}

/** What the note says a run of the merge step does in `scenario`. */
export function expectedRun(scenario: Scenario): Expected {
  const reports: number[] = [];
  let judgements = 0;
  const reportStatus = (): ReportStatus =>
    scenario.report.kind === 'refused'
      ? { status: 'failed', reason: scenario.report.reason }
      : { status: scenario.report.kind === 'repeated' ? 'repeated' : 'reported' };
  const end = (
    outcome: Outcome,
    exit: Expected['exit'],
    merge: MergeRequest | null = null,
  ): Expected => ({
    outcome,
    exit,
    judgements,
    reports: [...reports],
    merge,
    final: judgements,
    // "nothing written" for a refused composition; "no report status" for `not_current`.
    report: outcome === 'refused' || outcome === 'not_current' ? null : reportStatus(),
  });

  for (let n = 1; ; n += 1) {
    // Step 3: T0 is read; a failed read does not stop the run.
    const t0Failed = t0Fails(scenario, n);
    const spec = scenario.judgements[n - 1];
    if (spec === undefined) throw new ScenarioTooShort(n);
    if (n > 1 && spec.tips === 'unreadable-before')
      throw new Error('unreadable-before applies to the first judgement only');
    judgements = n;
    const { answer } = spec;

    // The exit table: "the composition refused (its code and detail; nothing written)".
    if (answer.status === 'refused') return end('refused', 2);

    const open = answer.decision === 'merge';
    let judgeAgain = false;
    if (open && (!answer.current || t0Failed)) {
      // Step 4: judged again before anything is published.
      judgeAgain = true;
    } else {
      // Step 5: the report in every mode; a decision that is not open ends the run here.
      reports.push(n);
      if (scenario.report.kind === 'refused') return end('report_failed', 2);
      if (answer.decision === 'block') return end('blocked', 1);
      if (!open) return end('observed', 0);
      // Step 6: the tips right before the merge; moved or unreadable tips are judged again.
      if (spec.tips === 'moved' || spec.tips === 'unreadable-after') judgeAgain = true;
    }
    if (judgeAgain) {
      // Step 7: at most three judgements.
      if (n < MOST_JUDGEMENTS) continue;
      return end('not_current', 2);
    }

    // Step 6: `Vcs.merge` with the base, head and tree of the decision record.
    const { subject } = scenario;
    const request: MergeRequest = {
      id: subject.pullRequest,
      base: subject.base,
      head: subject.head,
      tree: subject.tree,
    };
    const { merge } = scenario;
    if (merge.kind === 'merged') return end('merged', 0, request);
    if (merge.kind === 'enqueued') return end('enqueued', 0, request);
    return end('merge_refused', TARGET_REFUSALS.includes(merge.reason) ? 1 : 2, request);
  }
}
