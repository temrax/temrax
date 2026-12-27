import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseStackRequest } from '@temrax/schema/stack-protocol';
import { command, PASSED } from './support/test-command.ts';
import { adapter } from './support/queue-world.ts';
import { file, task, project, skipped, fixture } from './support/team-plan.ts';

test('stale_plan after a passing command counts the command that could not start', async (t) => {
  // Change the checkout between steps, after the first passing report was read.
  const f = fixture(
    t,
    project([task('alpha'), task('beta')]),
    undefined,
    {},
    () => async (request) => {
      const response = await adapter(request);
      if (parseStackRequest(request.input).operation === 'evidence')
        writeFileSync(join(request.cwd, 'suite.mjs'), 'changed');
      return response;
    },
  );
  const result = await f.check();
  assert.equal(result.reason, 'stale_plan', JSON.stringify(result));
  assert.deepEqual(f.starts(), ['alpha']);
  assert.equal(result.commands.length, 1);
  assert.partialDeepStrictEqual(result.commands, [{ name: 'alpha', outcome: 'passed' }]);
  assert.deepEqual(result.remaining, { base: 1 });
  assert.match(f.text(), /1 more command did not run\./u);
});

const a = task('alpha'),
  c = task('charlie'),
  d = task('delta-tests');
for (const [label, before, after, failedRules] of [
  ['red base and green change', [task('alpha', 'fail')], [d], 'base'],
  ['red base and red change', [task('alpha', 'fail')], [task('delta', 'fail')], 'base'],
  ['add passing command', [a], [a, d], undefined],
  ['add failing command', [a], [a, task('delta-tests', 'fail')], 'change'],
  ['remove first command', [a, c], [c], undefined],
] as const) {
  test('dual verification: ' + label, async (t) => {
    const f = fixture(t, project([...before]), { [file]: JSON.stringify(project([...after])) });
    const result = await f.check();
    assert.equal(result.outcome, failedRules ? 'blocked' : 'passed', JSON.stringify(result));
    assert.equal(result.failedRules, failedRules);
    assert.deepEqual(result.runs, { base: 1, change: 1 });
    const expected = [
      ...before.map((cmd) => ({ rules: 'base', name: cmd.name })),
      ...after.map((cmd) => ({ rules: 'change', name: cmd.name })),
    ];
    assert.equal(result.commands.length, expected.length);
    assert.partialDeepStrictEqual(result.commands, expected);
    // A red test is retried once within its own rule set.
    assert.deepEqual(
      f.starts().sort(),
      [...before, ...after]
        .flatMap((cmd) => (cmd.args?.includes('fail') ? [cmd.name, cmd.name] : [cmd.name]))
        .sort(),
    );
  });
}

test('ordinary verify refuses its own head as the base', async (t) => {
  const f = fixture(t);
  assert.partialDeepStrictEqual(await f.verify('run', f.merge), {
    reason: 'no_change',
    outcome: 'blocked',
  });
  assert.deepEqual(f.starts(), []);
});

for (const n of [1, 2, 3])
  test('stop at command ' + n + ' counts only unstarted selections', async (t) => {
    const selected = ['alpha', 'beta', 'charlie'].map((name) => task(name, 'stop-' + n, ['web/']));
    const f = fixture(t, project([...selected, task('docs', 'pass', ['docs/'])]), {
      'web/page': 'change',
    });
    const result = await f.check();
    assert.equal(result.reason, 'stale_plan', JSON.stringify(result));
    assert.equal(f.starts().length, n);
    assert.equal(result.commands.length, n);
    assert.deepEqual(result.skippedCommands, [skipped('docs')]);
    assert.deepEqual(result.remaining, n === 3 ? undefined : { base: 3 - n });
    const message = f.text().match(/(\d+) more commands? did not run\./u);
    assert.equal(message?.[1], n === 3 ? undefined : String(3 - n));
  });

for (const [reason, cmd] of [
  ['format_unknown', command({ format: 'other' })],
  ['report_tracked', command({ reports: [{ files: 'reports/*.xml' }] })],
  ['tool_missing', command({ tool: 'missing-tool-614' })],
] as const)
  test('team check explains ' + reason + ' without private paths', async (t) => {
    const f = fixture(t, project([cmd, a]), undefined, { 'reports/a.xml': PASSED });
    const result = await f.check();
    assert.equal(result.reason, reason, JSON.stringify(result));
    assert.equal(result.remaining, undefined);
    assert.deepEqual(f.starts(), []);
    assert.ok(f.text().includes('(' + reason + ')'));
    assert.ok(!JSON.stringify(result).includes(JSON.stringify(f.root).slice(1, -1)));
    assert.ok(!f.text().includes(f.root));
  });
