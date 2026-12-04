// What `stack-node` needs from a runner plugin beyond the core's `RunnerPlugin`: its test kind,
// the project's test files as the runner finds them, its own command and listing, and the reader
// of its listing report. Runner packages implement it without importing this package (dependency
// table row 3); the entry layer composes them.
import type { InventoryFile, RunnerPlugin } from '@temrax/core/evidence';
import type { Listing } from '@temrax/schema/stack-protocol';
import type { StepBody, StepCommand } from '@temrax/schema/verify';

/** The project's test files a runner runs, sorted; `unknown` when it cannot read the project. */
export type RunnerTests =
  | { readonly outcome: 'found'; readonly files: readonly string[] }
  | { readonly outcome: 'unknown' };

export interface StackRunner extends RunnerPlugin {
  readonly testKind: string;
  tests(): RunnerTests;
  /** The runner's own test command for `members`, its report going to `report`. */
  command(members: readonly string[], report: string): StepCommand;
  /**
   * Whether the command writes its report to stdout, which the core then saves at the report path,
   * instead of writing the file itself.
   */
  readonly reportsOnStdout: boolean;
  /** The command that lists the cases of `members`, or `null` when the runner has no list mode. */
  listing(members: readonly string[], report: string): Listing | null;
  /** Reads a listing report into files with their executable cases; throws when it cannot. */
  inventory(report: Uint8Array, step: StepBody): readonly InventoryFile[];
}
