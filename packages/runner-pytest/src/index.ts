// The `pytest` runner plugin (REQ-STACK-006, REQ-STACK-008, REQ-STACK-010): the project's pytest
// suite with pytest's own JUnit report, and pytest's list mode as the case inventory. It runs inside
// the `python` stack adapter's process; the adapter composes it, and its answers reach the core only
// through the stack protocol.
import type {
  InventoryFile,
  Qualification,
  RunnerEvidence,
  RunnerPlugin,
  StepDraft,
} from '@temrax/core/evidence';
import type { Listing } from '@temrax/schema/stack-protocol';
import type { StepBody, StepCommand } from '@temrax/schema/verify';
import {
  isPytestStep,
  pytestCommand,
  pytestListing,
  pytestRunnerName,
  pytestRunnerVersion,
  pytestTestKind,
} from './command.ts';
import {
  listedCaseIds,
  membersCollide,
  readPytestEvidence,
  type PytestEvidenceRefusal,
} from './evidence.ts';
import { readPytestListing, type PytestListingRefusal } from './listing.ts';
import { findPytestFiles } from './tests.ts';

export {
  isPytestStep,
  listingPathOf,
  pytestCommand,
  pytestListing,
  pytestRunnerName,
  pytestRunnerVersion,
  pytestTestKind,
} from './command.ts';
export {
  junitIdentity,
  membersCollide,
  readPytestEvidence,
  stripMemoryAddress,
} from './evidence.ts';
export type {
  PytestEvidence,
  PytestEvidenceRefusal,
  PytestFileEvidence,
  PytestReport,
} from './evidence.ts';
export { maximumListingBytes, readPytestListing } from './listing.ts';
export type { PytestListing, PytestListingRefusal } from './listing.ts';
export { findPytestFiles, isCandidatePath, maximumEntries, maximumTestFiles } from './tests.ts';
export type { PytestFiles } from './tests.ts';

/** Why a listing or a report gave nothing; the adapter answers `failed` or `tool_failed`. */
export class PytestRefusal extends Error {
  readonly code: PytestEvidenceRefusal | PytestListingRefusal;
  constructor(code: PytestEvidenceRefusal | PytestListingRefusal) {
    super(code);
    this.name = 'PytestRefusal';
    this.code = code;
  }
}

/** The project's candidate test files as this runner finds them, or `unknown`. */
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

export interface PytestRunner extends RunnerPlugin {
  readonly testKind: string;
  tests(): RunnerTests;
  /** The whole-suite command, its report going to `report`. */
  command(report: string): StepCommand;
  /** pytest's list mode for the same suite, or `null` for a report path it cannot pair. */
  listing(report: string): Listing | null;
  /** Reads a listing report into the step's files with their listed cases; throws when it cannot. */
  inventory(listing: Uint8Array, step: StepBody, exact?: boolean): readonly InventoryFile[];
  /** Reads a finished step's report against its listing; throws when it cannot. */
  read(input: RunnerReport): RunnerEvidence;
}

export interface PytestRunnerOptions {
  /** Setup identified a marker expression in the unchanged base configuration. */
  readonly marker?: boolean;
  /** Absolute path of the checkout the adapter answers for (its working folder). */
  readonly root: string;
}

export function pytestRunner(options: PytestRunnerOptions): PytestRunner {
  const { root } = options;
  const runner: PytestRunner = {
    runner: pytestRunnerName,
    runnerVersion: pytestRunnerVersion,
    testKind: pytestTestKind,
    tests: () => findPytestFiles(root),
    command: pytestCommand,
    listing: pytestListing,
    inventory(listing: Uint8Array, step: StepBody, exact?: boolean): readonly InventoryFile[] {
      if (!isPytestStep(step)) throw new PytestRefusal('foreign_step');
      const read = readPytestListing(listing, step.members, options.marker);
      if (read.outcome === 'refused') throw new PytestRefusal(read.reason);
      const exactIds = exact && !membersCollide(step.members) ? listedCaseIds(read.cases) : null;
      return [...read.files].map(([path, cases]) => ({
        path,
        testKind: pytestTestKind,
        cases: cases.length,
        ...(exact
          ? {
              detail:
                exactIds === null
                  ? null
                  : cases.map((nodeId) => ({
                      id: exactIds.get(nodeId)!,
                      outcome: null,
                    })),
            }
          : {}),
      }));
    },
    qualify(step: StepDraft): Qualification {
      // pytest captures no image: an image obligation is never this runner's.
      if (step.needs.capture) return { outcome: 'blocked', reason: 'capture_unproven' };
      return isPytestStep(step)
        ? { outcome: 'qualified', reason: null }
        : { outcome: 'blocked', reason: 'runner_unqualified' };
    },
    read(input: RunnerReport): RunnerEvidence {
      if (!isPytestStep(input.step)) throw new PytestRefusal('foreign_step');
      const read = readPytestEvidence({
        marker: options.marker ?? false,
        exact: input.exact ?? false,
        members: input.step.members,
        report: input.report,
        listing: input.listing,
        exit: input.exit,
      });
      if (read.outcome === 'refused') throw new PytestRefusal(read.reason);
      return {
        cases: read.cases,
        files: read.files.map((file) => ({
          path: file.path,
          testKind: pytestTestKind,
          cases: file.cases,
          failed: file.failed,
          ...(file.detail ? { detail: file.detail } : {}),
        })),
        fingerprint: null,
        images: [],
      };
    },
    /** Without its listing a report proves nothing about which cases ran. */
    evidence(report: Uint8Array, step: StepBody, exit: number | null): RunnerEvidence {
      return runner.read({ report, listing: null, step, exit });
    },
  };
  return Object.freeze(runner);
}
