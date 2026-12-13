import type { CaseCounts, StepBody } from './verify-types.ts';

/** A step as an adapter answers it: the core computes `id`. */
export type StepDraft = Omit<StepBody, 'id'>;
export type StackOperation =
  'describe' | 'layout' | 'affected' | 'steps' | 'inventory' | 'evidence';
export interface StackInputs {
  readonly describe: Readonly<Record<string, never>>;
  readonly layout: { readonly paths: readonly string[] };
  readonly affected: { readonly changed: readonly string[] };
  readonly steps: {
    readonly groups: readonly { readonly group: string; readonly members: readonly string[] }[];
  };
  readonly inventory: {
    readonly steps: readonly StepBody[];
    /** The reports of the listing commands the core ran, per requested step that has one. */
    readonly reports: readonly { readonly step: string; readonly report: string }[];
  };
  readonly evidence: {
    readonly step: StepBody;
    /** Repository-relative path of the runner's report. */
    readonly report: string;
    readonly reportDigest?: string;
    readonly exit: number | null;
  };
}
export type QualificationReason = 'runner_unqualified' | 'capture_unproven' | 'window_required';
/** Runner qualification of one obligation (REQ-STACK-006, claim 18). */
export type Qualification =
  | { readonly outcome: 'qualified'; readonly reason: null }
  | { readonly outcome: 'blocked'; readonly reason: QualificationReason };
/**
 * A command that lists a step's executable cases without running them. The adapter returns it as
 * data; the core runs it through the supervisor and passes its report to `inventory`.
 */
export interface Listing {
  readonly tool: string;
  readonly args: readonly string[];
  readonly cwd: string;
  /** Repository-relative path of the listing's report. */
  readonly report: string;
  /** `true` when the listing writes to stdout and the core saves that output at `report`. */
  readonly stdout: boolean;
}
/**
 * Where a step's report comes from: a file its command writes (`stdout` `false`, a path within the
 * step's outputs), or its captured stdout, which the core saves at `path` (`stdout` `true`). The
 * core passes `path` to `evidence`.
 */
export interface StepReport {
  readonly path: string;
  readonly stdout: boolean;
}
export interface CaseDetail {
  readonly id: string;
  /** Null only in a listing. */
  readonly outcome: 'passed' | 'failed' | 'skipped' | null;
}
export interface InventoryFile {
  /** Required in v2. Null on every file of a step when its cases cannot be distinguished. */
  readonly detail?: readonly CaseDetail[] | null;
  readonly path: string;
  readonly testKind: string;
  readonly cases: number;
}
/**
 * The executable cases of one step before any dispatch: `listed` with its files; `not_listable`
 * when its runner has no list mode, so the core compares case growth on the run's own report
 * (the `evidence` answer's `files`) before any green result; `failed` when the listing failed.
 */
export type StepInventory =
  | { readonly step: string; readonly outcome: 'listed'; readonly files: readonly InventoryFile[] }
  | { readonly step: string; readonly outcome: 'not_listable' | 'failed'; readonly files: null };
export interface EvidenceFile extends InventoryFile {
  readonly failed: number;
  /** V2 only. Checked failures or skips beyond this member's executable listing. */
  readonly unlistedNonPassing?: number;
}
/**
 * What a runner's report shows for one finished step. Its `files` are the step's case inventory
 * taken from the run itself: the input of the case-growth comparison after the run for a step
 * whose runner cannot list its cases (REQ-VERIFY-016).
 */
export interface RunnerEvidence {
  readonly reportDigest?: string;
  readonly cases: CaseCounts;
  readonly files: readonly EvidenceFile[];
  /** SHA-256 of the capture environment, or `null` when nothing was captured. */
  readonly fingerprint: string | null;
  readonly images: readonly { readonly case: string; readonly capture: string }[];
}
export interface StackOutputs {
  readonly describe: {
    readonly adapter: string;
    readonly adapterVersion: number;
    readonly pathClasses: readonly string[];
    readonly testKinds: readonly string[];
    readonly runners: readonly { readonly runner: string; readonly runnerVersion: number }[];
    readonly riskClasses: readonly string[];
    readonly fixed: readonly StepDraft[];
  };
  readonly layout: {
    readonly classes: readonly { readonly path: string; readonly class: string | null }[];
  };
  readonly affected: {
    readonly tests: readonly { readonly path: string; readonly testKind: string }[];
    readonly groups: readonly { readonly group: string; readonly members: readonly string[] }[];
    readonly unknown: readonly string[];
  };
  readonly steps: {
    readonly steps: readonly {
      readonly group: string;
      readonly step: StepDraft;
      readonly qualification: Qualification;
      readonly listing: Listing | null;
      readonly report: StepReport | null;
    }[];
  };
  readonly inventory: { readonly steps: readonly StepInventory[] };
  readonly evidence: RunnerEvidence & { readonly step: string };
}
export type StackRequest = {
  readonly [K in StackOperation]: {
    readonly protocol: 'temrax-stack';
    readonly version: 1 | 2;
    readonly operation: K;
    readonly tree: string;
    readonly input: StackInputs[K];
  };
}[StackOperation];
export type StackRefusalReason =
  'unsupported_operation' | 'invalid_request' | 'unreadable_tree' | 'tool_failed' | 'unavailable';
export type StackAnswer<K extends StackOperation> =
  | { readonly outcome: 'answered'; readonly output: StackOutputs[K] }
  | { readonly outcome: 'refused'; readonly reason: StackRefusalReason };
export type StackProtocolRefusalCode =
  | 'invalid_json'
  | 'invalid_document'
  | 'unsupported_version'
  | 'secret_value'
  | 'mismatched_answer';

export class StackProtocolRefusal extends Error {
  readonly code: StackProtocolRefusalCode;

  constructor(code: StackProtocolRefusalCode) {
    super(code);
    this.name = 'StackProtocolRefusal';
    this.code = code;
  }
}
