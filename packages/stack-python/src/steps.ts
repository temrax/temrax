// The steps `stack-python` proposes as data (record 0004 decision 11): one whole-suite test step per
// runner with the runner's command. The core runs every command through the supervisor. A Python
// project has no compiler of this stack's own and its static tools are configuration the adapter
// does not read, so there are no fixed steps.
import type { StepDraft } from '@temrax/core/evidence';
import type { PythonRunner } from './runners.ts';

/** Where a test step's report goes: below the checkout's own `.temrax/reports/` folder. */
export function reportPath(group: string): string {
  return `.temrax/reports/${group}.xml`;
}

/** The test step of one group, the whole suite of `runner` over its candidate `members`. */
export function testStep(
  runner: PythonRunner,
  group: string,
  members: readonly string[],
): StepDraft {
  const report = reportPath(group);
  return {
    label: group,
    class: 'test',
    testKind: runner.testKind,
    runner: runner.runner,
    members: [...members],
    command: runner.command(report),
    inputs: 'repository',
    outputs: [report],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
  };
}
