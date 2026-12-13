// What `stack-node` needs from a runner plugin beyond the core's `RunnerPlugin`: its test kind, the
// project's test files as the runner finds them, its obligations per group, its own command and
// listing, and the readers of its listing and its report. Runner packages implement it without
// importing this package (dependency table row 3); the entry layer composes them.
import type { InventoryFile, RunnerEvidence, RunnerPlugin } from '@temrax/core/evidence';
import type { Listing } from '@temrax/schema/stack-protocol';
import type { StepBody, StepCommand } from '@temrax/schema/verify';

/**
 * The project's test files a runner runs, sorted; `unknown` when it cannot read the project, with
 * the runner's reason where it names one. `definite` files are the runner's for sure; the others
 * are candidates its listing confirms, and a definite claim of another runner takes a candidate
 * away.
 */
export type RunnerTests =
  | { readonly outcome: 'found'; readonly files: readonly string[]; readonly definite: boolean }
  | { readonly outcome: 'unknown'; readonly reason?: string };

/** One obligation of a group: its members, and whether it is an image obligation. */
export interface RunnerObligation {
  /** `''` for the runner's plain obligation, else an identifier the step's label ends with. */
  readonly name: string;
  readonly members: readonly string[];
  readonly capture: boolean;
  /**
   * The folder the obligation's commands run in and its report lies below, relative to the root
   * with `/` (a workspace member); absent for the root itself.
   */
  readonly folder?: string;
}

export interface RunnerReport {
  /** The bytes of the step's report. */
  readonly exact?: boolean;
  readonly report: Uint8Array;
  /** The bytes of the step's other outputs, in the order of `outputs` (sorted), report left out. */
  readonly outputs: readonly Uint8Array[];
  /** The bytes of the step's listing report, `null` when there is none. */
  readonly listing: Uint8Array | null;
  readonly step: StepBody;
  readonly exit: number | null;
}

export interface StackRunner extends RunnerPlugin {
  readonly testKind: string;
  tests(): RunnerTests;
  /**
   * Whether the runner's commands run its whole suite as the tool's own configuration selects it,
   * naming no member: a group of such a runner is all of its files, never split, and its listing
   * says which files run (each must be a member).
   */
  readonly wholeSuite: boolean;
  /** The extension of the runner's report file: `xml` for JUnit, `json` for a JSON report. */
  readonly reportExtension: string;
  /** The obligations of a group of the runner's test files. */
  obligations(members: readonly string[]): readonly RunnerObligation[];
  /** The runner's own test command for an obligation, its report going to `report`. */
  command(obligation: RunnerObligation, report: string): StepCommand;
  /** Every file the command writes, the report among them, sorted. */
  outputs(report: string): readonly string[];
  /**
   * Whether the command writes its report to stdout, which the core then saves at the report path,
   * instead of writing the file itself.
   */
  readonly reportsOnStdout: boolean;
  /** The command that lists an obligation's cases, or `null` when the runner has no list mode. */
  listing(obligation: RunnerObligation, report: string): Listing | null;
  /** Reads a listing report into files with their executable cases; throws when it cannot. */
  inventory(report: Uint8Array, step: StepBody, exact?: boolean): readonly InventoryFile[];
  /** Reads a finished step's report, with its listing where the runner has one; throws when it cannot. */
  read(input: RunnerReport): RunnerEvidence;
}

/** The obligation a step was built from; its folder is the folder its command runs in. */
export function obligationOf(step: StepBody): RunnerObligation {
  const obligation = { name: '', members: step.members, capture: step.needs.capture };
  return step.command.cwd === '.' ? obligation : { ...obligation, folder: step.command.cwd };
}
