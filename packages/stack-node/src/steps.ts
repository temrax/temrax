// The test steps `stack-node` proposes as data (record 0004 decision 11): one test step per group
// with the command of its runner, its report below `.temrax/reports/`. The core runs every command
// through the supervisor. The build and static steps are in `checks.ts`.
import type { StepDraft } from '@temrax/core/evidence';
import type { StepBody } from '@temrax/schema/verify';
import type { RunnerObligation, StackRunner } from './runners.ts';

/**
 * Where a test step's report goes: below the checkout's own `.temrax/reports/` folder, named after
 * the step's label with the runner's report extension (`xml` or `json`).
 */
export function reportPath(label: string, extension = 'xml'): string {
  return `.temrax/reports/${label}.${extension}`;
}
const reportPattern = /^\.temrax\/reports\/([a-z][a-z0-9_-]{0,63})\.(?:xml|json)$/u;

/**
 * Where the listing of the step whose report is `report` goes, `null` for a path that is not a
 * report path. It derives from the report path, which the step's identity binds, never from the
 * label, which it does not.
 */
export function listingPath(report: string): string | null {
  const label = reportPattern.exec(report)?.[1];
  return label === undefined ? null : `.temrax/reports/${label}.list.json`;
}

/** The step's report: its one output in report form, `null` without exactly one. */
export function reportOf(step: Pick<StepBody, 'outputs'>): string | null {
  const reports = step.outputs.filter((output) => reportPattern.test(output));
  return reports.length === 1 ? reports[0]! : null;
}

/** The test step of one obligation, labelled `label`, run by `runner`. */
export function testStep(
  runner: StackRunner,
  label: string,
  obligation: RunnerObligation,
): StepDraft {
  const report = reportPath(label, runner.reportExtension);
  return {
    label,
    class: 'test',
    testKind: runner.testKind,
    runner: runner.runner,
    members: [...obligation.members],
    command: runner.command(obligation, report),
    inputs: 'repository',
    outputs: [...runner.outputs(report)],
    resources: [],
    needs: { window: false, capture: obligation.capture },
    fixed: false,
    risks: [],
    criteria: [],
  };
}
