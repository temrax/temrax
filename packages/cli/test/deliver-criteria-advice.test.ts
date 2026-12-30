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
const pythonSetup =
  'Add record_property as a parameter of the pytest test function. Call it once per name after the assertions. If pytest rejects it under xunit2, set junit_family to xunit1 in your existing pytest configuration.';
const goSetup =
  'Use t.Attr with Go 1.25+. With older Go, append one line per name to the file named by TEMRAX_PROOF when set.';
const jsSetup =
  "At the top of the file add import * as fs from 'node:fs'; or, in CommonJS, const fs = require('node:fs');";
const context = 'Vitest 3.2+ with { annotate } from the test context: ';
const vitestFallback =
  'If { annotate } is unavailable (for example, a custom test wrapper), Node tests can write to TEMRAX_PROOF instead:';
const vitestBrowserNote =
  'In browser-sandboxed tests without Node file access, mark the criterion open with `Criterion <name> open: <reason>`.';
const olderVitest =
  'For older or unknown Vitest versions, or when { annotate } is unavailable (for example, a custom test wrapper), Node tests can use a project test command with TEMRAX_PROOF (in browser-sandboxed tests without Node file access, mark the criterion open).';
const file =
  "if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, 'total-with-tax=' + total.toFixed(2) + '\\n');";

test('the examples follow the project commands, including a Vitest report written by npm', () => {
  const example = (stack: StackConfig) => criteriaStop(gaps, stack).next[0]!.split('\n').slice(1);
  const own = (tool: string, args: string[], format = 'junit-xml') =>
    example({ adapter: 'command', commands: [command({ tool, args, format })] });
  assert.deepEqual(example({ adapter: 'node' }), [
    'node --test: ' + node,
    context + vitest,
    olderVitest,
  ]);
  assert.deepEqual(own('node', ['--test', '--test-reporter=junit']), [node]);
  assert.deepEqual(
    own('npm', ['run', 'test', '--', '--reporter=junit', '--outputFile={reports}/vitest.xml']),
    [jsSetup, file, vitestBrowserNote],
  );
  assert.deepEqual(own('npm', ['run', 'test', '--', '--json'], 'jest-json'), [jsSetup, file]);
  assert.deepEqual(own('go', ['test', '-json'], 'go-json'), [
    goSetup,
    't.Attr("total-with-tax", fmt.Sprintf("%.2f", total))',
  ]);
  assert.deepEqual(example({ adapter: 'python' }), [pythonSetup, python]);
  assert.deepEqual(own('pytest', ['--junitxml=tests.xml']), [pythonSetup, python]);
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
    context + "await annotate(error.message, 'empty-order');",
    olderVitest,
  ]);
  assert.deepEqual(report({ adapter: 'python' }), [
    pythonSetup,
    'record_property("empty-order", str(error.value))',
  ]);
  assert.deepEqual(report(go), [goSetup, 't.Attr("empty-order", err.Error())']);
  assert.deepEqual(report(go, '-12'), [goSetup, 't.Attr("empty-order", fmt.Sprint(count))']);
  assert.deepEqual(report({ adapter: 'python' }, '12'), [
    pythonSetup,
    'record_property("empty-order", str(count))',
  ]);
  assert.deepEqual(report({ adapter: 'command', commands: [command({ format: 'jest-json' })] }), [
    jsSetup,
    "if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, 'empty-order=' + error.message + '\\n');",
  ]);
});

test('only a pinned Vitest release with a test context annotation gets that example', () => {
  const example = (tool: string, ...args: string[]) =>
    criteriaStop(
      { ...gaps, tests: [{ id: 'units', expected: '44' }] },
      { adapter: 'command', commands: [command({ tool, args, format: 'junit-xml' })] },
    )
      .next[0]!.split('\n')
      .slice(1);
  const measured = [
    jsSetup,
    "if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, 'units=' + String(count) + '\\n');",
    vitestBrowserNote,
  ];
  const annotation = [
    context + "await annotate(String(count), 'units');",
    vitestFallback,
    ...measured,
  ];
  assert.deepEqual(example('npx', 'vitest@3.2.0', 'run'), annotation);
  assert.deepEqual(example('pnpm', 'dlx', 'vitest@4.0.1'), annotation);
  assert.deepEqual(example('npm', 'exec', 'vitest@3.10.0'), annotation);
  assert.deepEqual(example('vitest', 'run'), measured);
  assert.deepEqual(example('npx', '--no-install', 'vitest', 'run', '--reporter=junit'), measured);
  for (const version of ['3.1.9', '2.9.0', '3.2.0-beta.1', 'latest', '^3.0.0']) {
    assert.deepEqual(example('npx', 'vitest@' + version), measured);
  }
  assert.deepEqual(example('npm', 'run', 'vitest@3.2.0'), measured);
});

test('a second reporter beside Jest adds no second instruction for the same file', () => {
  const commands = [
    command({ tool: 'npx', args: ['playwright', 'test'], format: 'junit-xml' }),
    command({ name: 'unit', tool: 'npx', args: ['jest', '--json'], format: 'jest-json' }),
  ];
  const advice = criteriaStop(gaps, { adapter: 'command', commands }).next[0]!;
  assert.deepEqual(advice.split('\n').slice(1), [jsSetup, file]);

  const vitestAndPlaywright = [
    command({ tool: 'npx', args: ['playwright', 'test'], format: 'junit-xml' }),
    command({ name: 'unit', tool: 'npx', args: ['vitest@3.2.0', 'run'], format: 'junit-xml' }),
    command({ name: 'legacy', tool: 'npx', args: ['jest', '--json'], format: 'jest-json' }),
  ];
  const combined = criteriaStop(gaps, { adapter: 'command', commands: vitestAndPlaywright })
    .next[0]!;
  assert.deepEqual(combined.split('\n').slice(1), [
    context + vitest,
    vitestFallback,
    jsSetup,
    file,
    vitestBrowserNote,
  ]);

  const unpinnedVitestAndJest = [
    command({ tool: 'npx', args: ['playwright', 'test'], format: 'junit-xml' }),
    command({
      name: 'unit',
      tool: 'npx',
      args: ['--no-install', 'vitest', 'run'],
      format: 'junit-xml',
    }),
    command({ name: 'legacy', tool: 'npx', args: ['jest', '--json'], format: 'jest-json' }),
  ];
  const combinedUnpinned = criteriaStop(gaps, {
    adapter: 'command',
    commands: unpinnedVitestAndJest,
  }).next[0]!;
  assert.deepEqual(combinedUnpinned.split('\n').slice(1), [jsSetup, file, vitestBrowserNote]);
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

test('unreadable forms share result guidance, while duplicate and reserved names keep their own advice', async (t) => {
  const at = await setup(t);
  const long = 'x'.repeat(201);
  const lines = [
    'Criterion 2bad: count => 2',
    'Criterion not.valid: count => 2',
    'Criterion ' + 'a'.repeat(65) + ': count => 2',
    'Criterion none open: no result',
    'Criterion none in file: no result',
    'Criterion none: count => 2',
    'Criterion none: ' + long,
    'Criterion units open: ' + long,
    'Criterion split: no arrow',
    'Criterion path in ../file: count => 2',
    'Criterion missing:  => 2',
    'Criterion request: ' + long + ' => 2',
    'Criterion value: count => ' + long,
  ];
  commit(at.world.work, lines.join('\n'));
  const { answer } = await deliveries(at).deliver();
  assert.equal(answer.reason, 'criteria_unreadable');
  assert.equal(answer.unreadable.length, lines.length);
  assert.equal(answer.message.match(/lowercase name like nan-discount/gu)?.length, 1);
  for (const why of ['named_twice', 'reserved_name'] as const) {
    const unreadable = [{ id: 'audit', line: 'Criterion audit: count => 2', why }];
    const advice = criteriaStop({ ...gaps, tests: [], unreadable }, { adapter: 'node' });
    assert.doesNotMatch(advice.message, /nan-discount/u);
    assert.ok(
      advice.next[0]!.endsWith(
        why === 'named_twice'
          ? 'Criterion audit: <request> => <value>'
          : 'Criterion audit dropped: written again as <another name>',
      ),
    );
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
  assert.match(answer.message, /Leave out secrets and control characters/u);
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
