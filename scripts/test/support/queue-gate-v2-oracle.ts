// The oracle of the counter-test for the queue gate wrapper, version 2. It is written from the
// appendix of the M7.4 design note alone (A: reasons, decision, red and green by role; B: the
// switch rule, would-run part 2, with part 1 beside it), never from the wrapper's code.
//
// Silent points of the note, and how this oracle decides them:
//  1. decide() also takes inputs the note's derivation never produces: a gate that ran in pull
//     request mode or beside a pin reason, pin reasons in pull request mode. The tables apply
//     literally: the gate reason and "a decision reported" follow from the gate alone, and red
//     follows the row of the mode and the column of the role.
//  2. A negative exit (-1) is "another exit": queue_run_failed, no decision reported.
//  3. Outcome.decided is the table's column "counts as a decision reported", not the run's raw
//     flag: exit 3, 4, any other exit, a signal and the time limit report no decision even when
//     the output folder holds decision.json.
//  4. gateReasons holds the one gate reason, or nothing.
//  5. Role: `<owner>/<repo>` is the repository argument. A reference that does not start with it
//     and a slash has no readable path part, and neither has one without an `@`: both give the
//     required role. The path part is compared byte for byte, without case folding. The ref after
//     the first `@` plays no part, also when it is empty.
//  6. Switch: only a missing file equals a missing file. A required file removed at X is a change,
//     and condition 1 then fails, as the shadow at S is either missing or present.
//  7. Switch, condition 2, since clarified in the note: "readable in the one form" is the header
//     line `# prettier-ignore`, then the whole document as one exact JSON object, with exactly one
//     launcher step `node scripts/queue-gate/v<n>/main.ts`. Two launcher steps, none, broken JSON
//     and a missing header line fail it. Triggers, jobs, `needs` and pinned actions are not part of
//     it: part 3 checks them on R@X, so a shadow with such a defect still meets condition 2.
//  8. Switch: when condition 2 or 3 fails there is no whole graph to compare in condition 4; the
//     rule gives required_file_changed whatever the files do.
//  9. Part 1: the running launcher is the one the run starts from, its graph read at S; a file of
//     that graph missing at X counts as changed.
// 10. Shadow run (condition 5): "total_count = length < 100" means total_count equals the length
//     of the list and that length is below 100. Readable, since clarified in the note: an object
//     with id and workflow_id safe integers; workflow_url, path, event and status strings;
//     head_sha a full commit ID of 40 lowercase hex digits; conclusion a string or null. One
//     unreadable run, even one that does not match, makes the whole list "no". workflow_url is
//     compared with the list's workflows URL, a slash and the run's own workflow_id. Only status
//     completed with conclusion success is green.

export const REQUIRED_WORKFLOW = '.github/workflows/queue-gate.yml';
export const SHADOW_WORKFLOW = '.github/workflows/queue-gate-shadow.yml';

export type Mode = 'queue' | 'pull_request';
export type Role = 'required' | 'shadow';
export type Stage = 'observing' | 'required';
export type PinReason = 'pin_unknown' | 'pin_unsupported';
export type Gate =
  | { readonly kind: 'not_started' }
  | { readonly kind: 'tool_unavailable' }
  | { readonly kind: 'ran'; readonly exit: number | null; readonly decided: boolean };

export interface DecisionCase {
  readonly mode: Mode;
  readonly role: Role;
  readonly stage: Stage;
  readonly subjectReasons: readonly string[];
  readonly pinReasons: readonly PinReason[];
  readonly wouldRunReasons: readonly string[];
  readonly gate: Gate;
}

export interface GateExpectation {
  readonly reason: string | null;
  readonly decisionReported: boolean;
}

export interface OutcomeExpectation {
  readonly gateReasons: readonly string[];
  readonly decided: boolean;
  readonly decision: 'would-pass' | 'would-block';
  readonly red: boolean;
}

interface ExitRow {
  readonly reason: string | null;
  /** The run's own flag (decision.json held) counts as a decision reported. */
  readonly flagCounts: boolean;
}

// Appendix A, the gate table for a gate that ran. Every exit not named here, a signal and the time
// limit share the last row.
const NAMED_EXITS: ReadonlyMap<number, ExitRow> = new Map([
  [0, { reason: null, flagCounts: true }],
  [1, { reason: 'queue_run_blocked', flagCounts: true }],
  [2, { reason: 'queue_run_void', flagCounts: true }],
  [3, { reason: 'queue_run_refused', flagCounts: false }],
]);
const OTHER_EXIT: ExitRow = { reason: 'queue_run_failed', flagCounts: false };

/** The gate's reason and whether it counts as a decision reported (Appendix A, gate table). */
export function expectedGate(gate: Gate): GateExpectation {
  if (gate.kind === 'not_started') return { reason: null, decisionReported: false };
  if (gate.kind === 'tool_unavailable')
    return { reason: 'tool_unavailable', decisionReported: false };
  const row = (gate.exit === null ? undefined : NAMED_EXITS.get(gate.exit)) ?? OTHER_EXIT;
  return { reason: row.reason, decisionReported: row.flagCounts && gate.decided };
}

/** The outcome Appendix A gives for one input: gate reasons, decision reported, decision, red. */
export function expectedOutcome(input: DecisionCase): OutcomeExpectation {
  const gate = expectedGate(input.gate);
  const gateReasons = gate.reason === null ? [] : [gate.reason];
  const reasons = new Set([
    ...input.subjectReasons,
    ...input.pinReasons,
    ...input.wouldRunReasons,
    ...gateReasons,
  ]);
  return {
    gateReasons,
    decided: gate.decisionReported,
    decision: reasons.size === 0 ? 'would-pass' : 'would-block',
    red: isRed(input, reasons.size > 0, gate.decisionReported),
  };
}

// Appendix A, the red table, first matching row; the failure row is no input of decide().
function isRed(input: DecisionCase, hasReasons: boolean, decisionReported: boolean): boolean {
  if (input.wouldRunReasons.length > 0) return true;
  if (input.role === 'required') return input.stage === 'required' && hasReasons;
  return input.mode === 'queue' && !decisionReported;
}

/** The role Appendix A gives for a `GITHUB_WORKFLOW_REF` value in a repository. */
export function expectedRole(workflowRef: string, repository: string): Role {
  const prefix = `${repository}/`;
  if (!workflowRef.startsWith(prefix)) return 'required';
  const rest = workflowRef.slice(prefix.length);
  const firstAt = rest.indexOf('@');
  if (firstAt < 0) return 'required';
  return rest.slice(0, firstAt) === SHADOW_WORKFLOW ? 'shadow' : 'required';
}

/** How the shadow at S reads; triggers, jobs, `needs` and pinned actions are part 3's. */
export interface ShadowReading {
  /** The first line is exactly `# prettier-ignore`. */
  readonly headerLine: boolean;
  /** Everything after the header line is one exact JSON object. */
  readonly exactJsonObject: boolean;
  /** The number of steps that run `node scripts/queue-gate/v<n>/main.ts`. */
  readonly launcherSteps: number;
}

/** Condition 2 of Appendix B: W@S reads in the one form with exactly one launcher step. */
export function readsInTheOneForm(reading: ShadowReading): boolean {
  return reading.headerLine && reading.exactJsonObject && reading.launcherSteps === 1;
}

/** What a scenario of the switch rule holds, read from its two commits (Appendix B). */
export interface SwitchFacts {
  /** R@X differs from R@S; a missing file equals only a missing file. */
  readonly requiredDiffers: boolean;
  /** Condition 1: W@S is present and equals R@X. */
  readonly shadowMatchesRequired: boolean;
  /** Condition 2 reads this. */
  readonly shadowReading: ShadowReading;
  /** Condition 3: the import graph of that launcher at S is whole. */
  readonly shadowGraphWhole: boolean;
  /** Condition 4: every file of that graph is equal at S and X. */
  readonly shadowGraphKept: boolean;
  /** Condition 5: the shadow's run on S is green. */
  readonly shadowRunGreen: boolean;
  /** Part 1: every file of the running launcher's graph at S is equal at X. */
  readonly runningGraphKept: boolean;
}

export interface SwitchExpectation {
  readonly requiredFileChanged: boolean;
  readonly wrapperChanged: boolean;
}

/** The presence of the two switch reasons Appendix B gives. */
export function expectedSwitch(facts: SwitchFacts): SwitchExpectation {
  const switchAllowed =
    facts.shadowMatchesRequired &&
    readsInTheOneForm(facts.shadowReading) &&
    facts.shadowGraphWhole &&
    facts.shadowGraphKept &&
    facts.shadowRunGreen;
  return {
    requiredFileChanged: facts.requiredDiffers && !switchAllowed,
    wrapperChanged: !facts.runningGraphKept,
  };
}

// "Complete on one page": GitHub's largest page holds 100 runs, so the list must stay below it.
const RUNS_BELOW = 100;

interface ReadableRun {
  readonly id: number;
  readonly workflow_id: number;
  readonly path: string;
  readonly event: string;
  readonly head_sha: string;
  readonly workflow_url: string;
  readonly status: string;
  readonly conclusion: string | null;
}

/** Condition 5 of Appendix B for one answer of the shadow file's runs list. */
export function expectedShadowRunGreen(
  answer: unknown,
  commit: string,
  workflowsUrl: string,
): boolean {
  if (!isObject(answer)) return false;
  const runs: unknown = answer['workflow_runs'];
  if (!Array.isArray(runs)) return false;
  if (answer['total_count'] !== runs.length || runs.length >= RUNS_BELOW) return false;
  const readable = runs.filter(isReadableRun);
  if (readable.length !== runs.length) return false;
  let latest: ReadableRun | null = null;
  for (const run of readable)
    if (isShadowRunOn(run, commit, workflowsUrl) && (latest === null || run.id > latest.id))
      latest = run;
  return latest !== null && latest.status === 'completed' && latest.conclusion === 'success';
}

function isShadowRunOn(run: ReadableRun, commit: string, workflowsUrl: string): boolean {
  return (
    run.path === SHADOW_WORKFLOW &&
    run.event === 'merge_group' &&
    run.head_sha === commit &&
    run.workflow_url === `${workflowsUrl}/${run.workflow_id}`
  );
}

function isReadableRun(value: unknown): value is ReadableRun {
  if (!isObject(value)) return false;
  const conclusion = value['conclusion'];
  return (
    Number.isSafeInteger(value['id']) &&
    Number.isSafeInteger(value['workflow_id']) &&
    ['path', 'event', 'workflow_url', 'status'].every(
      (field) => typeof value[field] === 'string',
    ) &&
    isFullCommitId(value['head_sha']) &&
    (conclusion === null || typeof conclusion === 'string')
  );
}

// A full commit ID as the note defines it: 40 lowercase hex digits.
const FULL_COMMIT_ID = /^[0-9a-f]{40}$/u;

function isFullCommitId(value: unknown): boolean {
  return typeof value === 'string' && FULL_COMMIT_ID.test(value);
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
