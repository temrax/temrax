import assert from 'node:assert/strict';
import test from 'node:test';
import type { StackConfig } from '@temrax/schema/config';
import { criteriaStop, proofParts, type CriteriaGaps } from '../src/cures.ts';
import { claimGaps } from '../src/delivery-proof.ts';
import { commit, deliveries } from './support/criteria.ts';
import { setup } from './support/delivery.ts';
import { command } from './support/test-command.ts';

test('the shared sentence names the check recorded beside a test', () => {
  const result = {
    id: 'total',
    in: null,
    text: 'total amount',
    expected: '2',
    state: 'proven',
    by: 'test',
    reason: null,
    named: 'before',
    changed: null,
  } as const;
  const parts = proofParts({
    schemaVersion: 1,
    kind: 'delivery-proof',
    subject: { base: 'a'.repeat(40), head: 'b'.repeat(40), tree: 'c'.repeat(40) },
    verify: '1'.repeat(64),
    review: null,
    criteria: [{ ...result, id: 'audit', by: 'check' }, result],
    none: null,
    unreadable: 0,
  });
  assert.deepEqual(parts, {
    count: '2 of 2 criteria',
    checked: '1 checked by a test, 1 by audit',
    notes: [],
  });
  const checkAlone = proofParts({
    schemaVersion: 1,
    kind: 'delivery-proof',
    subject: { base: 'a'.repeat(40), head: 'b'.repeat(40), tree: 'c'.repeat(40) },
    verify: '1'.repeat(64),
    review: null,
    criteria: [{ ...result, id: 'audit', by: 'check' }],
    none: null,
    unreadable: 0,
  });
  assert.deepEqual(checkAlone, {
    count: '1 of 1 criterion',
    checked: 'checked by audit',
    notes: [],
  });
});

const gaps: CriteriaGaps = {
  tests: [{ id: 'total-with-tax', expected: '107.70' }],
  files: [],
  later: false,
  missing: false,
  incomplete: false,
  unreadable: [],
};
const node = "await t.test('total-with-tax=' + total.toFixed(2), () => {});";
const vitest = "await annotate(total.toFixed(2), 'total-with-tax');";
const python = 'record_property("total-with-tax", f"{total:.2f}")';

test('the examples follow the project commands, including a Vitest report written by npm', () => {
  const example = (stack: StackConfig) => criteriaStop(gaps, stack).next[0]!.split('\n').slice(1);
  const own = (tool: string, args: string[], format = 'junit-xml') =>
    example({ adapter: 'command', commands: [command({ tool, args, format })] });
  assert.deepEqual(example({ adapter: 'node' }), ['node --test: ' + node, 'Vitest: ' + vitest]);
  assert.deepEqual(own('node', ['--test', '--test-reporter=junit']), [node]);
  assert.deepEqual(
    own('npm', ['run', 'test', '--', '--reporter=junit', '--outputFile={reports}/vitest.xml']),
    [vitest],
  );
  assert.deepEqual(own('npm', ['run', 'test', '--', '--json'], 'jest-json'), [
    "if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, 'total-with-tax=' + total.toFixed(2) + '\\n');",
  ]);
  assert.deepEqual(own('go', ['test', '-json'], 'go-json'), [
    't.Attr("total-with-tax", fmt.Sprintf("%.2f", total))',
  ]);
  assert.deepEqual(example({ adapter: 'python' }), [python]);
  assert.deepEqual(own('pytest', ['--junitxml=tests.xml']), [python]);
  assert.deepEqual(own('tool', []), [
    'If the environment variable TEMRAX_PROOF is set, append one line to the file it names: total-with-tax= followed by the value the test measured.',
  ]);
  // An exit-code check beside a Node test command never adds a spurious TEMRAX_PROOF line.
  assert.deepEqual(
    example({
      adapter: 'command',
      commands: [
        command({ tool: 'node', args: ['--test', '--test-reporter=junit'], format: 'junit-xml' }),
        command({
          name: 'audit',
          tool: 'node',
          args: ['scripts/audit.mjs'],
          format: 'exit-code',
          reports: 'stdout',
        }),
      ],
    }),
    [node],
  );
});

test('report a measured message or count without copying the requested text into code', () => {
  const report = (stack: StackConfig, expected = 'Order is empty') => {
    const tests = [{ id: 'empty-order', expected }];
    const stop = criteriaStop({ ...gaps, tests }, stack, true);
    assert.ok(stop.message.includes('empty-order (expected ' + JSON.stringify(expected) + ')'));
    const advice = stop.next[0]!;
    assert.ok(
      advice.startsWith(
        'Assert the result in the test, then report what the test measured, never the expected text itself.',
      ),
    );
    assert.ok(!advice.includes(expected));
    return advice.split('\n').slice(1);
  };
  const go = {
    adapter: 'command',
    commands: [command({ tool: 'go', format: 'go-json' })],
  } as const;
  assert.deepEqual(report({ adapter: 'node' }), [
    "node --test: await t.test('empty-order=' + error.message, () => {});",
    "Vitest: await annotate(error.message, 'empty-order');",
  ]);
  assert.deepEqual(report({ adapter: 'python' }), [
    'record_property("empty-order", str(error.value))',
  ]);
  assert.deepEqual(report(go), ['t.Attr("empty-order", err.Error())']);
  assert.deepEqual(report(go, '-12'), ['t.Attr("empty-order", fmt.Sprint(count))']);
  assert.deepEqual(report({ adapter: 'python' }, '12'), [
    'record_property("empty-order", str(count))',
  ]);
  assert.deepEqual(report({ adapter: 'command', commands: [command({ format: 'jest-json' })] }), [
    "if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, 'empty-order=' + error.message + '\\n');",
  ]);
});

test('repairing a file alone needs no unrelated example', () => {
  const stop = criteriaStop(
    { ...gaps, tests: [], files: [{ id: 'install-doc', path: 'docs/setup.md' }] },
    { adapter: 'node' },
  );
  assert.equal(
    stop.next[0],
    'Put the exact line of the criterion into docs/setup.md, or correct the criterion in a new commit.',
  );
  assert.doesNotMatch(stop.next.join('\n'), /total-with-tax/u);
});

test('no ordering of missing history, naming and evidence stops more than twice or repeats a gap', () => {
  // Each call can reveal, cure or ignore any subset of the three gaps.
  for (let walk = 0; walk < 8 ** 4; walk++) {
    let seen = 0;
    let stops = 0;
    const saved = new Set<string>();
    for (let step = 0; step < 4; step++) {
      const pending = (walk >> (3 * step)) & 7;
      const shown = claimGaps(
        {
          ...gaps,
          incomplete: Boolean(pending & 1),
          missing: Boolean(pending & 2),
          tests: pending & 4 ? gaps.tests : [],
        },
        (action, kind) => {
          if (action === 'seen') return saved.has(kind);
          if (action !== 'save' || saved.has(kind)) return false;
          saved.add(kind);
          return true;
        },
      );
      const expected = stops < 2 ? pending & ~seen : 0;
      if (shown === null) {
        assert.equal(expected, 0);
        continue;
      }
      const actual =
        (shown.incomplete ? 1 : 0) | (shown.missing ? 2 : 0) | (shown.tests.length ? 4 : 0);
      assert.equal(actual, expected);
      assert.ok(actual);
      seen |= actual;
      stops++;
    }
    assert.ok(stops <= 2);
  }
});

test('the stop quotes requested values but leaves secrets and control characters out', async (t) => {
  const at = await setup(t);
  const privateValue = ['ghp', 'A'.repeat(36)].join('_');
  commit(
    at.world.work,
    [
      'Criterion remove: after removing two => 3 left',
      'Criterion refuse: an excessive order => only 5 left',
      'Criterion hidden: confidential => ' + privateValue,
      'Criterion unsafe: display => bad\u001b[31m',
    ].join('\n'),
  );
  const { exit, answer } = await deliveries(at).deliver();
  assert.equal(exit, 1);
  assert.equal(answer.reason, 'criteria_unreadable');
  assert.ok(!JSON.stringify(answer).includes(privateValue));
  assert.equal(answer.unreadable.length, 2);
  assert.ok(answer.unreadable.some(({ line }: { line: string }) => line === '[hidden]'));
  assert.ok(answer.unreadable.every(({ line }: { line: string }) => !line.includes('\u001b')));
  assert.ok(
    answer.message.includes(
      'No test reports a value for: remove (expected "3 left"), refuse (expected "only 5 left").',
    ),
    answer.message,
  );
  assert.deepEqual(at.service.advances(), []);
});
