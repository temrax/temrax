// The steps `stack-node` proposes as data (record 0004 decision 11): the project's TypeScript check
// with the project's own compiler as a fixed step, and one test step per group with the command of
// its runner. The core runs every command through the supervisor. The project's build is not
// proposed: where it writes is in the project's TypeScript configuration, which the adapter does not
// evaluate, so no build output could be bounded to the checkout.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { StepDraft } from '@temrax/core/evidence';
import { findProjectCompiler } from './compiler.ts';
import type { RunnerObligation, StackRunner } from './runners.ts';

/** Where a test step's report goes: below the checkout's own `.temrax/reports/` folder. */
export function reportPath(group: string): string {
  return `.temrax/reports/${group}.xml`;
}
export function listingPath(group: string): string {
  return `.temrax/reports/${group}.list.json`;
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
  const report = reportPath(label);
  return {
    label,
    class: 'test',
    testKind: runner.testKind,
    runner: runner.runner,
    members: [...obligation.members],
    command: runner.command(obligation, report),
    inputs: 'repository',
    outputs: [report],
    resources: [],
    needs: { window: false, capture: obligation.capture },
    fixed: false,
    risks: [],
    criteria: [],
  };
}
