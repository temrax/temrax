// The command of the `node` runner: `node --test` over the step's members with Node's own JUnit
// reporter writing the step's one output. The runner builds the whole argument vector itself and
// vouches only for steps whose command is exactly the one it builds: nothing from a project, a
// configuration or a candidate is passed through to Node. `node` is a tool name the core resolves
// to the project's own Node (REQ-STACK-007), never Temrax's.
import type { StepDraft } from '@temrax/core/evidence';
import type { StepCommand } from '@temrax/schema/verify';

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
  const expected = nodeTestCommand(step.members, step.outputs[0]!);
  return (
    step.command.tool === expected.tool &&
    step.command.cwd === expected.cwd &&
    step.command.args.length === expected.args.length &&
    step.command.args.every((argument, index) => argument === expected.args[index])
  );
}
