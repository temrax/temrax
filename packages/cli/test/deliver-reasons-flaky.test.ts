// Flaky retry reporting and empty-commit delivery refusals.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { cures, passedOnSecond } from '../src/cures.ts';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { EARLIER_GREEN } from './support/earlier-run.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { HARMLESS } from '../../verify/test/support/git-settings.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const WINDOWS = process.platform === 'win32';

test('a test that passed only on its second attempt is named, and its delivery lands', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'flaky');
  // The settings of an ordinary project stand in its way as little as in the way of Git.
  for (const [key, value] of HARMLESS) git(world.work, ['config', key, value]);
  // A program with the name of Git's signer comes first on PATH and says when it was started.
  const signed = join(world.world.root, 'signed');
  const { PATH } = process.env;
  if (!WINDOWS) {
    const programs = join(world.world.root, 'programs');
    mkdirSync(programs);
    const text = `#!/bin/sh\necho started > '${signed}'\nexit 1\n`;
    writeFileSync(join(programs, 'gpg'), text, { mode: 0o755 });
    process.env.PATH = [programs, PATH].join(delimiter);
    t.after(() => (process.env.PATH = PATH));
  }
  const shown: string[] = [];
  const host = {
    ...hostFor([row]),
    output: (channel: string, bytes: Uint8Array) => shown.push(`${channel}: ${String(bytes)}`),
  };
  assert.equal(await deliverProject(host, target), EXIT.passed, JSON.stringify(world.last()));
  const { outcome, retried } = world.last();
  assert.equal(outcome, 'merged');
  assert.equal(retried.length, 1);
  assert.deepEqual([retried[0].step, retried[0].failed], ['node', ['fails once']]);
  assert.match(readFileSync(retried[0].details, 'utf8'), /Error: failed/u);
  assert.deepEqual(shown, [`stderr: ${passedOnSecond(retried)}\n`]);
  assert.ok(!JSON.stringify(service.calls).includes('fails once'));
  // Another delivery takes that run over. It starts nothing, and the run has said it already.
  // It says only that an earlier run ended.
  const { green } = world.last();
  assert.equal(await deliverProject(host, target), EXIT.passed);
  assert.deepEqual([world.last().green, world.last().retried, shown.length], [green, undefined, 2]);
  assert.ok(shown[1]!.startsWith('stderr: '), shown[1]);
  assert.match(shown[1]!.slice('stderr: '.length), EARLIER_GREEN);
  assert.equal(existsSync(signed), false);
  // The user's own commit would have started it.
  if (WINDOWS) return;
  git(world.work, ['config', '--unset', 'commit.template']);
  const author = ['-c', 'user.name=Example', '-c', 'user.email=author@example.invalid'];
  const own = ['-C', world.work, ...author, 'commit', '--allow-empty', '--message', 'Signed'];
  assert.throws(() => execFileSync(gitPath(), own, { env: process.env, stdio: 'ignore' }));
  assert.ok(existsSync(signed));
});

test('a delivery of an empty commit says that nothing changed and starts nothing', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  git(world.work, ['reset', '--quiet', '--hard', world.base]);
  git(world.work, ['commit', '--allow-empty', '--quiet', '--message', 'Nothing']);
  row.head = git(world.work, ['rev-parse', 'HEAD']).trim();
  const execution = () => assert.fail('nothing may start');
  const host = { ...hostFor([row]), execution };
  assert.equal(await deliverProject(host, { ...target, head: row.head }), EXIT.domainBlocked);
  const { stage, reason, detail, green } = world.last();
  assert.deepEqual([stage, reason, detail], ['plan', 'no_change', { hint: cures.noChange }]);
  assert.equal(green, undefined);
  assert.deepEqual(service.advances(), []);
});
