import assert from 'node:assert/strict';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { project, told } from './support/verify-at-once.ts';
import { gitPath } from './support/world.ts';

test('a second verification of one checkout stops at once and leaves the first one alone', async (t) => {
  const p = project(t);
  const { folder } = p.worktree('only');
  const first = p.verifyApart(folder).ended;
  await p.until(() => p.begun('only'), 'the first test begins');
  const link = join(p.root, 'link');
  symlinkSync(folder, link, 'junction');
  // Whatever it would do, and by whatever name. Nothing of it starts.
  const execution = () => assert.fail('started a job beside the first one');
  for (const [operation, at, more] of [
    ['run', link, []],
    ['run', folder, []],
    ['run', join(folder, 'test'), []],
    ['plan', folder, []],
    ['recheck', folder, ['--green', 'a'.repeat(64)]],
  ] as const) {
    const { exit, answer } = await p.verifyOn({ execution }, at, operation, ...more);
    assert.deepEqual([exit, answer.refusal], [EXIT.refused, 'checkout_busy'], operation);
    // The first one lives: it is named with since when, until when and the command that ends it.
    const [, since, latest] =
      /^Another Temrax verification is running in this checkout\. Start again when it has ended\. Its tests run since (\S+) and end by themselves at (\S+) at the latest\. To end them now: temrax slot cancel --acquisition [0-9a-f]{32}$/u.exec(
        answer.message,
      ) ?? [];
    assert.ok(since !== undefined && latest !== undefined, answer.message);
    // The step may run for the hour every project starts with.
    assert.equal(Date.parse(latest!) - Date.parse(since!), 3_600_000);
    assert.ok(Date.parse(since!) <= Date.now());
  }
  const progress = 'Verifying the change. This can take as long as the tests.\n';
  const still = 'Still verifying the change.\n';
  assert.equal(p.output.stderr.replaceAll(still, ''), progress.repeat(3));
  // The job of a merge queue asks for the checkout before it reads its plan.
  const lines: string[] = [];
  const queue = ['verify', 'queue-run', '--repository', folder, '--git', gitPath()];
  const folders = ['--plan', p.home, '--out', p.home, '--attempt', '1'];
  const host = { ...p.host, execution, write: (line: string) => void lines.push(line) };
  assert.equal(await run([...queue, ...folders], host), EXIT.refused);
  const queueAnswer = JSON.parse(lines.at(-1)!);
  assert.equal(queueAnswer.refusal, 'checkout_busy');
  assert.match(
    queueAnswer.message,
    /^Another Temrax verification is running in this checkout\. Start again when it has ended\. Its tests run since \S+ and end by themselves at \S+ at the latest\. To end them now: temrax slot cancel --acquisition [0-9a-f]{32}$/u,
  );
  p.letGo();
  const own = told(await first);
  assert.equal(own.outcome, 'passed');
  assert.equal(p.witness().length, 2);
  // Alone it says the same.
  assert.deepEqual(told(await p.verify(folder)), own);

  // Nobody knows who owns a checkout when the record of the owners cannot be read.
  const owners = join(placesOf(p.home).state, 'verify', 'jobs', 'owners', 'state.json');
  writeFileSync(owners, '{}');
  const { exit, answer } = await p.verifyOn({ execution }, folder);
  assert.deepEqual([exit, answer.refusal], [EXIT.refused, 'state_unreadable']);
});

test('the command a refusal names ends the tests of the living verification', async (t) => {
  const p = project(t);
  const { folder } = p.worktree('only');
  const first = p.verify(folder);
  await p.until(() => p.begun('only'), 'the first test begins');
  const refused = await p.verify(folder);
  const [, acquisition] = /temrax slot cancel --acquisition ([0-9a-f]{32})$/u.exec(
    refused.answer.message,
  )!;
  const lines: string[] = [];
  const host = { ...p.host, write: (line: string) => void lines.push(line) };
  const cancel = ['slot', 'cancel', '--acquisition', acquisition!, '--config-dir', folder];
  assert.equal(await run(cancel, host), EXIT.passed, lines.join());
  const { exit, answer } = await first;
  assert.notEqual(exit, EXIT.passed);
  assert.notEqual(answer.outcome, 'passed');
  // Its test was ended and never reached its last line; the checkout is free at once.
  p.letGo();
  assert.equal((await p.verify(folder)).answer.outcome, 'passed');
  assert.equal(p.witness().filter((line) => line.startsWith('end only ')).length, 1);
});
