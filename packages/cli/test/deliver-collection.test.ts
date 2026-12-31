import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { NAME } from './support/gate-world.ts';
import { makeHost } from './support/world.ts';
import { accountHome } from './support/account-home.ts';
import { typedIn } from './support/typed-in.ts';
import { setup } from './support/delivery.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('a decided delivery starts one collection in the background and does not depend on it', async (t) => {
  const { world, target, row, hostFor } = await setup(t);
  accountHome(t, world.host.home);
  // Nobody sees an exception of the callback, so it only notes what it got.
  const started: { written: string; command: string }[] = [];
  const host = (background: Host['background']): Host => ({ ...hostFor([row]), background });
  const note: Host['background'] = (argv) => {
    const { outcome } = JSON.parse(world.world.lines.at(-1)!);
    started.push({ written: outcome, command: argv.join(' ') });
  };
  // A refusal is no decision.
  await assert.rejects(deliverProject({ ...hostFor([]), background: note }, target), {
    code: 'pull_refused',
  });
  assert.deepEqual(started, []);
  const exit = await deliverProject(host(note), target);
  const line = JSON.parse(world.world.lines.at(-1)!);
  const { git: program } = target.repo;
  const command = `observe --repository ${world.work} --fetch --main refs/remotes/origin/main --github-repository ${NAME} --github-pull-request ${row.number} --git ${program} --gh ${target.gh}`;
  // The decision was written before. What the run inherits has tests of its own (collection.test.ts).
  assert.deepEqual([exit, started], [EXIT.passed, [{ written: 'merged', command }]]);
  const failing = host(() => {
    throw new Error('no process can start');
  });
  assert.equal(await deliverProject(failing, target), EXIT.passed);
  const { outcome, green } = JSON.parse(world.world.lines.at(-1)!);
  assert.deepEqual([outcome, green], ['merged', line.green]);

  // Non-main default branch passes --main refs/remotes/origin/<bound>.
  const trunk = await setup(t, 'pass', 'trunk');
  accountHome(t, trunk.world.host.home);
  const trunkStarted: string[] = [];
  const trunkHost: Host = {
    ...trunk.hostFor([trunk.row]),
    background: (argv) => {
      trunkStarted.push(argv.join(' '));
    },
  };
  assert.equal(await deliverProject(trunkHost, trunk.target), EXIT.passed);
  assert.deepEqual(trunkStarted, [
    `observe --repository ${trunk.world.work} --fetch --main refs/remotes/origin/trunk --github-repository ${NAME} --github-pull-request ${trunk.row.number} --git ${trunk.target.repo.git} --gh ${trunk.target.gh}`,
  ]);
});

test('the name of the calling session never changes a delivery', async (t) => {
  const { world, row, hostFor } = await setup(t);
  typedIn(t, world.work);
  const { sessionMarks } = placesOf(world.host.home);
  const deliver = async (named: Record<string, string>) => {
    const host = hostFor([row]);
    const environment = { ...host.environment, ...named };
    const exit = await run(['deliver'], { ...host, environment });
    return [exit, JSON.parse(world.world.lines.at(-1)!)];
  };
  // The tests of the first call serve all of them.
  assert.equal((await deliver({}))[0], EXIT.passed);
  const reference = await deliver({});
  assert.ok(!existsSync(sessionMarks));
  const caller = { CLAUDE_CODE_SESSION_ID: '0a1b2c3d-0000-4000-8000-00000000000a' };
  assert.deepEqual(await deliver(caller), reference);
  const [mark, ...others] = readdirSync(sessionMarks);
  assert.deepEqual(others, []);
  assert.equal(JSON.parse(readFileSync(join(sessionMarks, mark!), 'utf8')).head, world.head);
  rmSync(sessionMarks, { recursive: true });
  writeFileSync(sessionMarks, 'A file in place of the folder');
  assert.deepEqual(await deliver(caller), reference);
  assert.equal(readFileSync(sessionMarks, 'utf8'), 'A file in place of the folder');
});

test('the command that starts a collection ends while the collection still runs', async (t) => {
  const { root } = makeHost(t);
  const file = (name: string) => join(root, name);
  // It waits to be released, or until the test's folder is gone.
  const waiting =
    'while (existsSync(process.argv[2]) && !existsSync(process.argv[3])) await new Promise((done) => setTimeout(done, 20));';
  writeFileSync(
    file('collection.mjs'),
    `import { existsSync, writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], '');
console.log('from the collection');
${waiting}
if (existsSync(process.argv[2])) writeFileSync(process.argv[4], '');`,
  );
  const host = JSON.stringify(new URL('../src/host.ts', import.meta.url).href);
  const names = ['started', 'release', 'ended'].map(file);
  writeFileSync(
    file('command.mjs'),
    `import { startAlone } from ${host};
startAlone(${JSON.stringify(file('collection.mjs'))})(${JSON.stringify(names)}, process.env);
startAlone(${JSON.stringify(file('absent.mjs'))})([], process.env);
console.log('from the command');`,
  );
  const until = async (name: string) => {
    while (!existsSync(file(name))) await delay(20);
  };
  const command = spawn(process.execPath, [file('command.mjs')], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  command.stdout.on('data', (part) => (output += part));
  // `close` comes only when nobody holds the output any more.
  assert.deepEqual(await once(command, 'close'), [0, null]);
  await until('started');
  assert.equal(output.trim(), 'from the command');
  assert.equal(existsSync(file('ended')), false);
  writeFileSync(file('release'), '');
  await until('ended');
});
