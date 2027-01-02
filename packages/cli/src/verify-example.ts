// A fixed example for a first-time user. No project, Git, test files or saved evidence.
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { JUnitRefusal, nativeOutcome, readJUnit } from '@temrax/schema/junit';
import { temraxCommand } from './cli-name.ts';
import type { Host } from './host.ts';
import { EXIT, type ExitCode } from './outcome.ts';

const single = 'One item costs 125 cents';
const pair = 'Two items cost 250 cents';
const cart = `
import assert from 'node:assert/strict';
import test from 'node:test';

function total(price, quantity) {
  return price;
}

test('${single}', () => assert.equal(total(125, 1), 125));
test('${pair}', () => assert.equal(total(125, 2), 250));
`;

function cartResults(report: Buffer) {
  try {
    const { cases } = readJUnit(report);
    if (cases.length !== 2) return;
    const passed = cases.find((item) => nativeOutcome('node', item) === 'passed');
    const failed = cases.find((item) => nativeOutcome('node', item) === 'failed');
    if (passed?.name === single && failed?.name === pair)
      return { passed: [passed.name], failed: [failed.name] };
  } catch (error) {
    if (!(error instanceof JUnitRefusal)) throw error;
  }
  return;
}

export function verifyExample(host: Host): ExitCode {
  const run = spawnSync(
    host.node,
    ['--input-type=module', '--test-reporter=junit', '--eval', cart],
    {
      cwd: dirname(host.node),
      env: {},
      timeout: 15000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    },
  );
  const results = !run.error && run.status === 1 ? cartResults(run.stdout) : undefined;
  const exit = results ? EXIT.domainBlocked : EXIT.refused;
  const message = results
    ? `Example only. PASS: ${single}. FAIL: ${pair}. The cart charges 125 cents because it ignores quantity. Exit 1 is expected. Run "${temraxCommand('verify check')}" for your project.`
    : 'Temrax could not confirm the example results. Check that Node can run the built-in tests. No project tests ran.';
  host.write(
    JSON.stringify({
      command: 'verify',
      operation: 'example',
      exit,
      outcome: results ? 'red' : 'not_run',
      provesDelivery: false,
      ...results,
      message,
    }),
  );
  host.terminal?.()?.show(message);
  return exit;
}
