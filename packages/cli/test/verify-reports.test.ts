import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { identifyStep } from '@temrax/core/evidence';
import { pytestCommand, pytestListing, pytestRunner } from '@temrax/runner-pytest';
import type { Obligation } from '@temrax/verify';
import { listingArguments, reportArguments } from '../src/verify-reports.ts';

function pytestObligation(report = '.temrax/reports/pytest.xml', cwd = '.'): Obligation {
  const command = pytestCommand(cwd === '.' ? report : report.slice((cwd + '/').length));
  const step = identifyStep({
    label: 'pytest',
    class: 'test',
    testKind: 'pytest',
    runner: 'pytest',
    members: ['tests/test_sample.py'],
    command: { ...command, cwd },
    inputs: 'repository',
    outputs: [report],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
  });
  return {
    step,
    qualification: pytestRunner({ root: '.' }).qualify(step),
    report: { path: report, stdout: false },
  };
}

test('reportArguments and listingArguments bind pytest to the same private cache_dir outside the checkout', () => {
  const root = join('C:', 'private reports', 'run 1');
  const obligation = pytestObligation();
  const listing = pytestListing('.temrax/reports/pytest.xml')!;
  const expectedCache = join(root, '.temrax', 'reports', 'pytest.cache');

  const boundRun = reportArguments(root, obligation);
  assert.deepEqual(boundRun, [
    '-B',
    '-m',
    'pytest',
    '--rootdir=.',
    `--junitxml=${join(root, '.temrax', 'reports', 'pytest.xml')}`,
    '-o',
    `cache_dir=${expectedCache}`,
  ]);

  const boundList = listingArguments(root, obligation.step, listing);
  assert.deepEqual(boundList, [...listing.args, '-o', `cache_dir=${expectedCache}`]);

  // Nested workspace cwd keeps the exact same cache directory for listing and execution.
  const nested = pytestObligation('services/api/.temrax/reports/unit.xml', 'services/api');
  const nestedCache = join(root, 'services', 'api', '.temrax', 'reports', 'unit.cache');
  const nestedRun = reportArguments(root, nested);
  const nestedList = listingArguments(root, nested.step, listing);
  assert.equal(nestedRun?.at(-1), `cache_dir=${nestedCache}`);
  assert.equal(nestedList.at(-1), `cache_dir=${nestedCache}`);
});

test('listingArguments leaves non-pytest runners and malformed report paths untouched', () => {
  const root = join('C:', 'private reports', 'run 2');
  const obligation = pytestObligation();
  const listing = pytestListing('.temrax/reports/pytest.xml')!;
  assert.deepEqual(
    listingArguments(root, { ...obligation.step, runner: 'node' }, listing),
    listing.args,
  );
  assert.deepEqual(
    listingArguments(root, { ...obligation.step, outputs: ['../outside.xml'] }, listing),
    listing.args,
  );
});

test('reportArguments still rejects malformed or mismatched pytest report paths', () => {
  const root = join('C:', 'private-reports', 'run-2');
  const obligation = pytestObligation();
  assert.equal(
    reportArguments(root, {
      ...obligation,
      report: { path: '../outside.xml', stdout: false },
    }),
    null,
  );
  assert.equal(
    reportArguments(root, {
      ...obligation,
      step: {
        ...obligation.step,
        command: {
          ...obligation.step.command,
          args: [...obligation.step.command.args, '--junitxml=.temrax/reports/other.xml'],
        },
      },
    }),
    null,
  );
});
