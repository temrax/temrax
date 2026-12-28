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
import { readWorkspaces } from '@temrax/core/workspaces';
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

export { FIXED_PART_MS, nodeTestParts } from './parts.ts';
export { nodePartStep } from './command.ts';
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

/** Why the runner cannot say which `node --test` files the project has. */
export type NodeUnknownReason =
  /** The root's or a member's `package.json` is broken, or its `scripts` is no object. */
  | 'manifest_unread'
  /** The root's `test` script is not `node --test` in the read form, nor another runner's tool. */
  | 'script_unread'
  /** A test file whose path Node's child would read as an option. */
  | 'option_like_file'
  /** The workspace declaration lies outside its fixed form (`@temrax/core/workspaces`). */
  | 'workspace_unread'
  /** A workspace member has a `test` script of its own that this runner does not run. */
  | 'member_tests';
/** The project's test files as this runner runs them (definite), or `unknown` when it cannot say. */
export type RunnerTests =
  | { readonly outcome: 'found'; readonly files: readonly string[]; readonly definite: boolean }
  | { readonly outcome: 'unknown'; readonly reason: NodeUnknownReason };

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
  inventory(report: Uint8Array, step: StepBody, exact?: boolean): readonly InventoryFile[];
  read(input: {
    readonly exact?: boolean;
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

/**
 * `null` when no workspace member runs tests of its own: every member's `test` script is absent or
 * plainly runs another shipped runner's tool, as at the root. Else why not: the root's script alone
 * says nothing about a member that runs `node --test`, a wrapper or any other tool itself, so the
 * runner never answers from it as if the project had no other tests.
 */
function membersWithoutOwnTests(
  root: string,
): 'manifest_unread' | 'workspace_unread' | 'member_tests' | null {
  const workspaces = readWorkspaces(root);
  if (workspaces.outcome === 'unknown') return 'workspace_unread';
  if (workspaces.outcome === 'none') return null;
  for (const member of workspaces.members) {
    const lookup = readTestScript(join(root, ...member.split('/')));
    if (lookup === 'unreadable') return 'manifest_unread';
    if (readNodeTestScript(lookup.script).outcome !== 'other') return 'member_tests';
  }
  return null;
}

export function nodeRunner(options: NodeRunnerOptions): NodeRunner {
  const { root } = options;
  return Object.freeze<NodeRunner>({
    runner: nodeRunnerName,
    runnerVersion: nodeRunnerVersion,
    testKind: nodeTestKind,
    tests(): RunnerTests {
      const lookup = readTestScript(root);
      if (lookup === 'unreadable') return { outcome: 'unknown', reason: 'manifest_unread' };
      const members = membersWithoutOwnTests(root);
      if (members !== null) return { outcome: 'unknown', reason: members };
      const script = readNodeTestScript(lookup.script);
      if (script.outcome === 'other') return { outcome: 'found', files: [], definite: true };
      if (script.outcome === 'unknown') return { outcome: 'unknown', reason: 'script_unread' };
      const files = findNodeTestFiles(root, script.patterns);
      // A test file Node's child would read as an option cannot be run as a file: unknown.
      if (!files.every(isLiteralMember)) return { outcome: 'unknown', reason: 'option_like_file' };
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
    evidence(report: Uint8Array, step: StepBody, exit: number | null): RunnerEvidence {
      return this.read({ report, step, exit, outputs: [], listing: null });
    },
    read({ report, step, exit, exact = false }): RunnerEvidence {
      if (!isNodeTestStep(step)) throw new NodeReportRefusal('foreign_step');
      const read = readNodeEvidence({ members: step.members, report, exit, root, exact });
      if (read.outcome === 'refused') throw new NodeReportRefusal(read.reason);
      return {
        cases: read.cases,
        files: read.files.map((file) => ({
          path: file.path,
          testKind: nodeTestKind,
          cases: file.cases,
          failed: file.failed,
          ...(file.detail !== undefined ? { detail: file.detail } : {}),
        })),
        fingerprint: null,
        images: [],
      };
    },
  });
}
