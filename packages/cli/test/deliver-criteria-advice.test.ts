import assert from 'node:assert/strict';
import test from 'node:test';
import type { StackConfig } from '@temrax/schema/config';
import { criteriaStop, type CriteriaGaps } from '../src/cures.ts';
import { command } from './support/test-command.ts';

const gaps: CriteriaGaps = {
  tests: ['total-with-tax'],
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
    'If the environment variable TEMRAX_PROOF is set, append the line total-with-tax=107.70 to the file it names.',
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
