// The command of the `node` runner: `node --test` over the step's members with Node's own JUnit
// reporter writing the step's one output. The runner builds the whole argument vector itself and
// vouches only for steps whose command is exactly the one it builds: nothing from a project, a
// configuration or a candidate is passed through to Node. `node` is a tool name the core resolves
// to the project's own Node (REQ-STACK-007), never Temrax's.
import type { StepDraft } from '@temrax/core/evidence';
import {
  stepIdentity,
  stepDraftIsCanonical,
  type StepBody,
  type StepCommand,
} from '@temrax/schema/verify';
import { TEST_CONCURRENCY } from './parts.ts';

export const nodeRunnerName = 'node';
export const nodeRunnerVersion = 1;
export const nodeTestKind = 'node';

/**
 * `node --test --test-reporter=junit --test-reporter-destination=<report> -- <members…>`: `--` ends
 * Node's options, so a member is always a file. Node hands each file to a child process as its
 * argument, where a path that starts with `-` would still be read as an option: such a member is
 * never proposed (see `isLiteralMember`).
 */
export function nodeTestCommand(members: readonly string[], report: string): StepCommand {
  return {
    tool: 'node',
    args: [
      '--test',
      '--test-reporter=junit',
      `--test-reporter-destination=${report}`,
      '--',
      ...members,
    ],
    cwd: '.',
  };
}

// Keep small parts portable at their original limit. Larger parts can use more lanes on the worker.
const MAX_PART_CONCURRENCY = 5;

function partConcurrency(members: readonly string[]): string {
  const ceiling = Math.min(MAX_PART_CONCURRENCY, Math.max(TEST_CONCURRENCY, members.length));
  return '--test-concurrency=' + ceiling;
}

function partCommand(members: readonly string[], report: string): StepCommand {
  const command = nodeTestCommand(members, report);
  return {
    ...command,
    args: ['--test', partConcurrency(members), ...command.args.slice(1)],
  };
}

// A base plan has at most 4,096 steps. The worker number alone names a report only
// while there is one source command. The final source may be just one file.
const maximumSourceIndex = 4_096;

function partReport(path: string): boolean {
  const match = /^\.temrax\/reports\/node-part-[1-8](?:-([1-9][0-9]{0,3}))?\.xml$/u.exec(path);
  return match !== null && (match[1] === undefined || Number(match[1]) <= maximumSourceIndex);
}

/** Only a plain Node test may give a part. Every path remains a literal original member. */
export function nodePartStep(
  step: StepBody,
  members: readonly string[],
  index: number,
  sourceIndex?: number,
): StepBody | null {
  if (
    !isNodeTestStep(step) ||
    step.fixed ||
    step.needs.capture ||
    step.resources.length !== 0 ||
    !Number.isInteger(index) ||
    index < 1 ||
    index > 8 ||
    members.length === 0 ||
    (sourceIndex === undefined && members.length >= step.members.length) ||
    (sourceIndex !== undefined &&
      (!Number.isInteger(sourceIndex) || sourceIndex < 1 || sourceIndex > maximumSourceIndex))
  )
    return null;
  const allowed = new Set(step.members);
  if (!members.every((file) => allowed.has(file))) return null;
  const label = 'node-part-' + index + (sourceIndex === undefined ? '' : '-' + sourceIndex);
  const report = '.temrax/reports/' + label + '.xml';
  const draft = {
    ...step,
    label,
    members,
    outputs: [report],
    command: partCommand(members, report),
  };
  return stepDraftIsCanonical(draft) ? { ...draft, id: stepIdentity(draft) } : null;
}

/** Whether Node's child process reads `member` as a file, not as an option. */
export function isLiteralMember(member: string): boolean {
  return !member.startsWith('-');
}

/** Whether `step` is exactly a test step this runner builds; it vouches for nothing else. */
export function isNodeTestStep(step: StepDraft): boolean {
  if (step.class !== 'test' || step.runner !== nodeRunnerName || step.testKind !== nodeTestKind)
    return false;
  if (step.members.length === 0 || step.outputs.length !== 1 || step.needs.window) return false;
  if (!step.members.every(isLiteralMember)) return false;
  const report = step.outputs[0]!;
  const expected =
    partReport(report) && step.command.args[1] === partConcurrency(step.members)
      ? partCommand(step.members, report)
      : nodeTestCommand(step.members, report);
  return (
    step.command.tool === expected.tool &&
    step.command.cwd === expected.cwd &&
    step.command.args.length === expected.args.length &&
    step.command.args.every((argument, index) => argument === expected.args[index])
  );
}
