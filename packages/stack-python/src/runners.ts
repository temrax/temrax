// What `stack-python` needs from a runner plugin beyond the core's `RunnerPlugin`: its test kind, the
// project's candidate test files, its whole-suite command and listing, and the readers of its
// listing and its report. Runner packages implement it without importing this package (dependency
// table row 3); the entry layer composes them.
import type { InventoryFile, RunnerEvidence, RunnerPlugin } from '@temrax/core/evidence';
import type { Listing } from '@temrax/schema/stack-protocol';
import type { StepBody, StepCommand } from '@temrax/schema/verify';

/** The project's candidate test files a runner runs, sorted; `unknown` when it cannot say. */
export type RunnerTests =
  | { readonly outcome: 'found'; readonly files: readonly string[] }
  | { readonly outcome: 'unknown' };

/** A finished step's report with the listing the core ran for it. */
export interface RunnerReport {
  readonly exact?: boolean;
  readonly report: Uint8Array;
  readonly listing: Uint8Array | null;
  readonly step: StepBody;
  readonly exit: number | null;
}

export interface PythonRunner extends RunnerPlugin {
  readonly testKind: string;
  tests(): RunnerTests;
  /**
   * The runner's command for its whole suite as the project's configuration selects it, naming no
   * member, its report going to `report` (a file the command writes).
   */
  command(report: string): StepCommand;
  /** The command that lists the whole suite's cases, or `null` for a report path it cannot pair. */
  listing(report: string): Listing | null;
  /** Reads a listing report into files with their executable cases; throws when it cannot. */
  inventory(listing: Uint8Array, step: StepBody, exact?: boolean): readonly InventoryFile[];
  /** Reads a finished step's report against its listing; throws when it cannot. */
  read(input: RunnerReport): RunnerEvidence;
}
