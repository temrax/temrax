import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { reading } from '../../core/test/support/live-answers.ts';
import { EXIT } from '../src/outcome.ts';
import { example } from './support/deliver-main.ts';
import { git } from './support/gate-world.ts';

test('a delivery looks afresh right before its merge and its push, and forgets after both', async (t) => {
  const { world, run, watch } = await example(t);
  const steps: { readonly step: string; readonly reading: number }[] = [];
  watch.seen = (step) => steps.push({ step, reading: reading() });
  assert.equal(await run(), EXIT.passed, JSON.stringify(world.last()));
  const looks = ['merge', 'push'].map((change) => {
    const at = steps.findIndex(({ step }) => step === change);
    const now = steps[at]!.reading;
    const look = steps.findIndex(({ reading }) => reading === now);
    // The pull request, the checkout and the push destination, all read at this moment.
    assert.deepEqual(
      [...new Set(steps.slice(look, at).map(({ step }) => step))],
      ['github', 'status', 'rev-parse', 'remote', 'config'],
      change,
    );
    assert.equal(steps[at + 1]!.reading, now + 1, change);
    return steps.slice(look, at).map(({ step }) => step);
  });
  // Neither look contains a question that the delivery had asked before it.
  assert.deepEqual(looks[0], looks[1]);
  const merge = steps.findIndex(({ step }) => step === 'merge');
  assert.ok(steps.slice(0, merge).some(({ reading }) => reading < steps[merge]!.reading));
});

test('a setting that came in during the delivery stops it before the merge', async (t) => {
  const { world, run, watch, current, pushes } = await example(t);
  let questions = 0;
  watch.seen = (step) => {
    // The first question to GitHub comes after the delivery has read the settings.
    if (step === 'github' && ++questions === 1)
      git(world.work, ['config', 'filter.toy.clean', 'cat']);
  };
  await assert.rejects(run(), { code: 'base_changed' });
  assert.equal(current(), world.head);
  assert.deepEqual(pushes, []);
});

test('every test delivers the way the program does, as one command with a memory', () => {
  const packages = join(import.meta.dirname, '..', '..');
  const past = readdirSync(packages)
    .map((name) => `${name}/test`)
    .filter((folder) => existsSync(join(packages, folder)))
    .flatMap((folder) =>
      readdirSync(join(packages, folder), { recursive: true, encoding: 'utf8' }).map(
        (file) => `${folder}/${file.replaceAll('\\', '/')}`,
      ),
    )
    .filter((file) => file.endsWith('.ts'))
    .filter((file) => file !== 'cli/test/support/deliver-command.ts')
    .filter((file) =>
      /import (?:\{[^}]*\bdeliverProject\b[^}]*\}|\* as \w+) from '[^']*\/src\/deliver\.ts'/u.test(
        readFileSync(join(packages, file), 'utf8'),
      ),
    );
  // They would ask Git everything anew, which no user's delivery does. `support/deliver-command.ts` does not.
  assert.deepEqual(past, []);
});
