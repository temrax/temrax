import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { makeRepository } from './support/test-command.ts';
import { asksForOne } from './support/ready-line.ts';
import { makeHost } from './support/world.ts';

test('only a real Node test command can cover an uncounted suite beside Python', async (t) => {
  for (const [name, manifest, covered] of [
    ['empty', {}, false],
    ['build', { name: 'ui', scripts: { build: 'tsc' } }, false],
    ['suite', { scripts: { test: 'node --test' } }, true],
  ] as const) {
    const { root, host, lines } = makeHost(t);
    const folder = makeRepository(root, {
      'package.json': JSON.stringify(manifest),
      'ci/test_plan.py': 'def test_plan(): pass\n',
      ...(covered
        ? { 'checks/verify.js': 'import test from "node:test"; test("works",()=>{});\n' }
        : {}),
    });
    const exit = await run(['init', '--repository', folder], host);
    const answer = JSON.parse(lines.at(-1)!);
    assert.equal(exit, covered ? EXIT.passed : EXIT.refused, name);
    assert.equal(existsSync(join(folder, 'temrax.config.json')), covered);
    if (covered) {
      assert.equal(answer.stack, 'node');
      assert.equal(answer.notRun[0].file, 'ci/test_plan.py');
    } else {
      assert.equal(answer.refusal, 'stack_unsupported');
      assert.match(answer.message, /ci\/test_plan\.py/u);
      asksForOne(answer.message);
      assert.deepEqual(answer.changed ?? [], []);
    }
  }
});
