// The `node` runner plugin (REQ-STACK-006, REQ-STACK-010): `node --test` with Node's own JUnit
// reporter. It runs inside a stack adapter's process; the adapter composes it, and its answers
// reach the core only through the stack protocol.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
  isLiteralMember,
  isNodeTestStep,
  nodeRunnerName,
  nodeRunnerVersion,
  nodeTestCommand,
  nodeTestKind,
} from './command.ts';
import { readNodeEvidence, type NodeEvidenceRefusal } from './evidence.ts';
import { findNodeTestFiles, readNodeTestScript } from './tests.ts';

export { nodeRunnerName, nodeRunnerVersion, nodeTestCommand, nodeTestKind } from './command.ts';
export { readNodeEvidence } from './evidence.ts';
export type { NodeEvidence, NodeEvidenceRefusal, NodeFileEvidence } from './evidence.ts';
export { findNodeTestFiles, readNodeTestScript } from './tests.ts';

/** Why a report gave no evidence; the adapter answers such a step `tool_failed`. */
export class NodeReportRefusal extends Error {
  readonly code: NodeEvidenceRefusal;
  constructor(code: NodeEvidenceRefusal) {
    super(code);
    this.name = 'NodeReportRefusal';
    this.code = code;
  }
}

/** The project's test files as this runner runs them (definite), or `unknown` when it cannot say. */
export type RunnerTests =
  | { readonly outcome: 'found'; readonly files: readonly string[]; readonly definite: boolean }
  | { readonly outcome: 'unknown' };

/** One obligation of a group; the node runner has only plain ones. */
export interface RunnerObligation {
  readonly name: string;
  readonly members: readonly string[];
  readonly capture: boolean;
}

export interface NodeRunner extends RunnerPlugin {
  readonly testKind: string;
  tests(): RunnerTests;
  /** Its command names the members, so a group may be any of its files and is split into chunks. */
  readonly wholeSuite: boolean;
  /** Node's JUnit report. */
  readonly reportExtension: string;
  obligations(members: readonly string[]): readonly RunnerObligation[];
  command(obligation: RunnerObligation, report: string): StepCommand;
  outputs(report: string): readonly string[];
  /** Node's reporter writes the report file itself. */
  readonly reportsOnStdout: boolean;
  /** `node --test` has no list mode: its inventory is taken from the run's own report. */
  listing(obligation: RunnerObligation, report: string): Listing | null;
  inventory(report: Uint8Array, step: StepBody): readonly InventoryFile[];
  read(input: {
    readonly report: Uint8Array;
    readonly outputs: readonly Uint8Array[];
    readonly listing: Uint8Array | null;
    readonly step: StepBody;
    readonly exit: number | null;
  }): RunnerEvidence;
}

export interface NodeRunnerOptions {
  /** Absolute path of the checkout the adapter answers for (its working folder). */
  readonly root: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The project's `test` script (`undefined` without one), or `unreadable` for a broken manifest. */
function readTestScript(root: string): { readonly script: unknown } | 'unreadable' {
  let manifest: unknown;
  try {
    // As npm and pnpm read it: JSON.parse, the last of repeated names wins.
    manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    return 'unreadable';
  }
  if (!isRecord(manifest)) return 'unreadable';
  if (!Object.hasOwn(manifest, 'scripts')) return { script: undefined };
  const scripts = manifest['scripts'];
  if (!isRecord(scripts)) return 'unreadable';
  return { script: Object.hasOwn(scripts, 'test') ? scripts['test'] : undefined };
}

export function nodeRunner(options: NodeRunnerOptions): NodeRunner {
  const { root } = options;
  return Object.freeze<NodeRunner>({
    runner: nodeRunnerName,
    runnerVersion: nodeRunnerVersion,
    testKind: nodeTestKind,
    tests(): RunnerTests {
      const lookup = readTestScript(root);
      if (lookup === 'unreadable') return { outcome: 'unknown' };
      const script = readNodeTestScript(lookup.script);
      if (script.outcome === 'other') return { outcome: 'found', files: [], definite: true };
      if (script.outcome === 'unknown') return { outcome: 'unknown' };
      const files = findNodeTestFiles(root, script.patterns);
      // A test file Node's child would read as an option cannot be run as a file: unknown.
      if (!files.every(isLiteralMember)) return { outcome: 'unknown' };
      return { outcome: 'found', files, definite: true };
    },
    wholeSuite: false,
    reportExtension: 'xml',
    obligations: (members) => [{ name: '', members, capture: false }],
    command: (obligation, report) => nodeTestCommand(obligation.members, report),
    outputs: (report) => [report],
    reportsOnStdout: false,
    listing: () => null,
    inventory(): readonly InventoryFile[] {
      throw new NodeReportRefusal('unreadable_report');
    },
    qualify(step: StepDraft): Qualification {
      // Node captures no image: an image obligation is never this runner's.
      if (step.needs.capture) return { outcome: 'blocked', reason: 'capture_unproven' };
      return isNodeTestStep(step)
        ? { outcome: 'qualified', reason: null }
        : { outcome: 'blocked', reason: 'runner_unqualified' };
    },
    read({ report, step, exit }): RunnerEvidence {
      return this.evidence(report, step, exit);
    },
    evidence(report: Uint8Array, step: StepBody, exit: number | null): RunnerEvidence {
      if (!isNodeTestStep(step)) throw new NodeReportRefusal('foreign_step');
      const read = readNodeEvidence({ members: step.members, report, exit, root });
      if (read.outcome === 'refused') throw new NodeReportRefusal(read.reason);
      return {
        cases: read.cases,
        files: read.files.map((file) => ({
          path: file.path,
          testKind: nodeTestKind,
          cases: file.cases,
          failed: file.failed,
        })),
        fingerprint: null,
        images: [],
      };
    },
  });
}
