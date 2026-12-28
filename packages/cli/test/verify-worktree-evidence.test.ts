// The native readers see the same reports in an ignored directory and a worktree.
// Feed their real evidence into execution with scripted slots, without installing a test tool.
import assert from 'node:assert/strict';
import { join, sep } from 'node:path';
import test from 'node:test';
import { playwrightRunner, playwrightTestMatch } from '@temrax/runner-playwright';
import { pytestRunner, pytestCommand } from '@temrax/runner-pytest';
import { vitestRunner, readVitestEvidence } from '@temrax/runner-vitest';
import type { StepBody } from '@temrax/schema/verify';
import { executePlan } from '@temrax/verify';
import { ends, executionWorld, toyAdapter } from '../../verify/test/support/execution.ts';
import { testStep } from '../../verify/test/support/world.ts';
import { writeFiles } from './support/test-command.ts';

const folder = 'scratch/linked';
const bytes = (object: unknown) => Buffer.from(JSON.stringify(object));

function readEvidence(root: string, step: StepBody, member: string) {
  const file = join(root, member).split(sep).join('/');
  if (step.runner === 'pytest') {
    const runner = pytestRunner({ root });
    assert.deepEqual(runner.tests(), { outcome: 'found', files: [member] });
    const path = 'reports/pytest.xml';
    const native = { ...step, outputs: [path], command: pytestCommand(path) };
    const listing = Buffer.from(member + '::test_one\n\n1 test collected in 0.01s\n');
    const report = Buffer.from(
      '<testsuites><testsuite name="pytest" tests="1" failures="0" errors="0" skipped="0"><testcase classname="scratch.linked.test_a" name="test_one"/></testsuite></testsuites>',
    );
    assert.equal(runner.inventory(listing, native)[0]?.cases, 1);
    return runner.read({ step: native, listing, report, exit: 0 });
  }
  if (step.runner === 'vitest') {
    const runner = vitestRunner({ root, tool: () => 'vitest' });
    const found = runner.tests();
    assert.equal(found.outcome, 'found');
    assert.ok(found.files.includes(member));
    const listing = bytes([{ file, name: 'one' }]);
    const report = Buffer.from(
      `<testsuites><testsuite name="${member}"><testcase classname="${member}" name="one"/></testsuite></testsuites>`,
    );
    const results = bytes({
      testResults: [
        {
          name: file,
          assertionResults: [
            { title: 'one', ancestorTitles: [], status: 'passed', failureMessages: [] },
          ],
        },
      ],
    });
    assert.equal(runner.inventory(listing, step)[0]?.cases, 1);
    return readVitestEvidence({ root, step, report, results, listing, exit: 0 });
  }
  const runner = playwrightRunner({ root, tool: () => 'playwright' });
  const found = runner.tests();
  assert.equal(found.outcome, 'found');
  assert.ok(found.files.includes(member));
  const native = {
    ...step,
    outputs: ['reports/playwright.json'],
    command: runner.command(
      { members: [member], capture: false, name: '' },
      'reports/playwright.json',
    ),
  };
  const dir = join(root, 'scratch').split(sep).join('/');
  const spec = 'linked/alpha.test.ts';
  const tree = (ran: boolean) =>
    bytes({
      config: {
        rootDir: dir,
        projects: [
          { name: 'chromium', testDir: dir, testMatch: [playwrightTestMatch], testIgnore: [] },
        ],
      },
      suites: [
        {
          title: spec.split('/').join(sep),
          file: spec,
          specs: [
            {
              title: 'one',
              file: spec,
              tags: [],
              tests: [
                {
                  projectName: 'chromium',
                  ...(ran
                    ? {
                        expectedStatus: 'passed',
                        status: 'expected',
                        results: [{ retry: 0, status: 'passed' }],
                      }
                    : { results: [], status: 'skipped' }),
                },
              ],
            },
          ],
        },
      ],
      errors: [],
      ...(ran ? { stats: { expected: 1, unexpected: 0, skipped: 0, flaky: 0 } } : {}),
    });
  const listing = tree(false);
  assert.equal(runner.inventory(listing, native)[0]?.cases, 1);
  return runner.read({ step: native, listing, report: tree(true), outputs: [], exit: 0 });
}

for (const runner of ['vitest', 'playwright', 'pytest']) {
  for (const registered of [true, false]) {
    test(`${runner} counts an ignored file in ${registered ? 'a registered worktree and blocks' : 'an ordinary folder and passes'}`, async (t) => {
      const leaf = runner === 'pytest' ? 'test_a.py' : 'alpha.test.ts';
      const member = folder + '/' + leaf;
      const step = testStep(member, { testKind: runner, runner, inputs: 'repository' });
      const world = await executionWorld(t, {
        baseFiles: {
          '.gitignore': 'scratch/\n',
          'package.json': JSON.stringify({
            devDependencies: { vitest: '5.1.2', '@playwright/test': '1.61.1' },
          }),
          'playwright.config.ts':
            "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'scratch', projects: [{ name: 'chromium', use: { browserName: 'chromium' } }] });\n",
        },
        groups: [{ group: 'toy-alpha', steps: [step] }],
      });
      const toy = world.world.toy;
      if (registered) toy.run('worktree', 'add', '--no-checkout', '--detach', folder, 'HEAD');
      writeFiles(toy.repository, { [member]: ' ' });
      const name = runner === 'pytest' ? leaf : 'alpha';
      const planned = world.stepOf(name);
      const evidence = readEvidence(toy.repository, planned, member);
      assert.deepEqual(
        evidence.files.map(({ path, cases }) => [path, cases]),
        [[member, 1]],
      );
      const adapter = toyAdapter(toy.repository, () => ({
        outcome: 'answered',
        output: { step: planned.id, ...evidence },
      }));
      const run = await executePlan(world.input({ [name]: ends(0, 'one') }, { adapter }));
      assert.equal(run.outcome, 'executed');
      assert.equal(run.verdict, registered ? 'blocked' : 'passed', JSON.stringify(run.obligations));
      assert.equal(run.reason, registered ? 'no_results' : null);
    });
  }
}
