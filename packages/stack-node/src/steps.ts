// The steps `stack-node` proposes as data (record 0004 decision 11): the project's TypeScript check
// with the project's own compiler as a fixed step, and one test step per group with the command of
// its runner. The core runs every command through the supervisor. The project's build is not
// proposed: where it writes is in the project's TypeScript configuration, which the adapter does not
// evaluate, so no build output could be bounded to the checkout.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { StepDraft } from '@temrax/core/evidence';
import type { StepBody } from '@temrax/schema/verify';
import { findProjectCompiler } from './compiler.ts';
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

export type FixedSteps =
  | { readonly outcome: 'found'; readonly steps: readonly StepDraft[] }
  | { readonly outcome: 'unavailable' };

/**
 * The fixed steps of the project in `root`: with a `tsconfig.json`, the type check `tsc --noEmit
 * --incremental false --composite false --pretty false -p tsconfig.json` with the launcher of the
 * project's own compiler. The flags keep the compiler's build information out of the run
 * (`--noEmit` alone still writes it for an incremental project, and a composite one writes it even
 * when the check fails). Like every project tool, the check runs under the project's configuration
 * with the run's permissions (record 0004 decision 10: no sandbox), so what it may write is not the
 * adapter's to bound. A project with a `tsconfig.json` but no compiler inside the checkout is
 * unavailable, never a project without the check.
 */
export function fixedSteps(root: string): FixedSteps {
  if (!existsSync(join(root, 'tsconfig.json'))) return { outcome: 'found', steps: [] };
  const compiler = findProjectCompiler(root);
  if (compiler.outcome !== 'found') return { outcome: 'unavailable' };
  return {
    outcome: 'found',
    steps: [
      {
        label: 'typecheck',
        class: 'static',
        testKind: null,
        runner: null,
        members: [],
        command: {
          tool: 'node',
          args: [
            compiler.launcher,
            '--noEmit',
            '--incremental',
            'false',
            '--composite',
            'false',
            '--pretty',
            'false',
            '-p',
            'tsconfig.json',
          ],
          cwd: '.',
        },
        inputs: 'repository',
        outputs: [],
        resources: [],
        needs: { window: false, capture: false },
        fixed: true,
        risks: [],
        criteria: [],
      },
    ],
  };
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
