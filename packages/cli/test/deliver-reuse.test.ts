import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath, makeHost } from './support/world.ts';
import { accountHome } from './support/account-home.ts';
import { typedIn } from './support/typed-in.ts';
import { setup, greenDigests } from './support/delivery.ts';

test('delivery keeps the original result for identical trees and a test-neutral advance', async (t) => {
  const { world, hostFor, row, service, onRead, listings } = await setup(t, 'counted');
  const { work } = world;
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8');
  const evidenceRoot = join(world.world.home, '.temrax', 'state', 'verify', 'evidence');
  const evidence = (key: string) => join(evidenceRoot, key.slice(0, 2), key);
  const greens = () => greenDigests(world.world.home);
  const deliver = async (blockedAt?: number) => {
    const host = hostFor([row]);
    const target = await project(host, work, gitPath());
    const exit = await deliverProject(host, target);
    const line = JSON.parse(world.world.lines.at(-1)!);
    if (blockedAt !== undefined) {
      assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
      assert.ok(line.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'));
      assert.equal(service.advances().length, blockedAt);
    } else {
      assert.equal(exit, EXIT.passed, JSON.stringify(line));
      assert.equal(line.outcome, 'merged');
    }
    assert.equal(line.head, row.head);
    assert.equal(line.base, row.base);
    assert.equal(line.tree, git(work, ['merge-tree', '--write-tree', row.base, row.head]));
    assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
    assert.equal(git(work, ['status', '--porcelain']), '');
    assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);
    return line.green;
  };
  const digest = await deliver();
  const initial = starts();
  assert.equal(listings(), 1);
  assert.equal(initial, 'S');
  assert.equal(await deliver(), digest);
  git(work, ['commit', '--allow-empty', '-qm', 'No content change']);
  row.head = git(work, ['rev-parse', 'HEAD']);
  const prior = service.advances().length;
  assert.equal(await deliver(), digest);
  assert.equal(listings(), 1);
  assert.equal(starts(), 'S');
  assert.deepEqual(
    service
      .advances()
      .slice(prior)
      .map(({ variables }) => [variables.base, variables.head]),
    [[row.base, row.head]],
  );
  row.base = git(work, [
    'commit-tree',
    git(work, ['rev-parse', row.base + '^{tree}']),
    '-p',
    row.base,
    '-m',
    'Base metadata only',
  ]);
  assert.equal(await deliver(), digest);
  row.base = world.commitOn(
    row.base,
    { 'docs/other.md': 'Independent note.\n' },
    'Independent documentation',
  );
  git(work, ['checkout', '--quiet', row.branch]);
  assert.notEqual(
    git(work, ['merge-tree', '--write-tree', row.base, row.head]),
    git(work, ['rev-parse', row.head + '^{tree}']),
  );
  assert.equal(await deliver(), digest);
  assert.equal(listings(), 1);
  assert.equal(starts(), initial);
  const { head: landed, base } = service.advances().at(-1)!.variables;
  assert.equal(base, row.base);
  assert.equal(git(work, ['show', '-s', '--format=%P', landed!]), row.base + ' ' + row.head);
  assert.equal(
    git(work, ['rev-parse', landed + '^{tree}']),
    git(work, ['merge-tree', '--write-tree', row.base, row.head]),
  );

  const branchBase = row.base;
  const advances = service.advances().length;
  for (const [path, reason] of [
    ['src/a.ts', 'merge_conflict'],
    ['src/other.ts', 'verify_stale'],
  ] as const) {
    row.base = world.commitOn(world.base, { [path]: 'export const a = 99;\n' }, 'Move the base');
    git(work, ['checkout', '--quiet', row.branch]);
    const host = hostFor([row]);
    const exit = await deliverProject(host, await project(host, work, gitPath()));
    const answer = world.last();
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
    if (reason === 'merge_conflict') {
      assert.equal(answer.merge.refused, reason);
      assert.equal(answer.judgements, 0);
    } else
      assert.ok(
        answer.decision.reasons.some((r: { code: string }) => r.code === reason),
        JSON.stringify(answer),
      );
    assert.equal(service.advances().length, advances);
    assert.equal(starts(), initial);
    assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
    assert.equal(git(work, ['status', '--porcelain']), '');
    assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);
  }
  row.base = branchBase;

  const late = join(work, 'after-lookup');
  onRead(() => writeFileSync(late, 'untracked'));
  const racing = hostFor([row]);
  await assert.rejects(deliverProject(racing, await project(racing, work, gitPath())), {
    code: 'dirty_tree',
  });
  assert.equal(service.advances().length, advances);
  rmSync(late);

  // A supporting record can disappear after discovery, before the fresh platform read.
  assert.deepEqual(greens(), [digest]);
  const green = JSON.parse(readFileSync(evidence(digest), 'utf8'));
  assert.equal(green.binding.head, world.head);
  assert.notEqual(green.binding.head, row.head);
  const receipt = evidence(green.steps[0].record);
  let removed = false;
  onRead(() => {
    if (!removed) {
      rmSync(receipt);
      removed = true;
    }
  });
  const before = service.advances().length;
  accountHome(t, world.host.home);
  let collections = 0;
  const host = { ...hostFor([row]), background: () => collections++ };
  const exit = await deliverProject(host, await project(host, work, gitPath()));
  assert.equal(removed, true);
  // The gate decided, and its decision blocks. That is worth a collection, too.
  assert.equal(collections, 1);
  const blocked = world.last();
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(blocked));
  assert.equal(blocked.green, digest);
  assert.ok(
    blocked.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'),
    JSON.stringify(blocked),
  );
  assert.equal(service.advances().length, before);
  assert.equal(starts(), initial);
  assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
  assert.equal(git(work, ['status', '--porcelain']), '');
  assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);

  // A missing receipt before discovery requires fresh work, even for the same tree.
  // A fresh result alone cannot repair an unreadable older journal entry.
  const fresh = await deliver(before);
  assert.notEqual(fresh, digest);
  assert.deepEqual(greens().sort(), [digest, fresh].sort());
  assert.equal(starts(), initial + initial);
  assert.equal(listings(), 2);
});

test('a second clone cannot use the first journal even with the same approvals and evidence', async (t) => {
  const { world, hostFor, row, service, target, listings } = await setup(t, 'counted');
  const { work } = world;
  const host = hostFor([row]);
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8').length;
  assert.equal(await deliverProject(host, target), EXIT.passed);
  const first = world.last().green;
  const count = starts();
  assert.equal(count, 1);
  assert.equal(listings(), 1);
  const foreign = join(work, 'foreign-file');
  writeFileSync(foreign, 'untracked');
  assert.equal(await deliverProject(host, target), EXIT.domainBlocked);
  assert.equal(world.last().reason, 'dirty_tree');
  assert.equal(service.advances().length, 1);
  assert.equal(starts(), count);
  rmSync(foreign);
  const beforeClone = listings();
  const clone = join(world.world.root, 'second');
  git(work, ['clone', '--no-local', '--quiet', work, clone]);
  const ref = 'refs/temrax/approvals';
  git(clone, ['fetch', '--quiet', work, ref + ':' + ref]);
  git(clone, ['remote', 'set-url', 'origin', 'https://github.com/' + NAME + '.git']);
  assert.equal(git(clone, ['rev-parse', 'HEAD']), row.head);
  const next = await deliverProject(host, await project(host, clone, gitPath()));
  assert.equal(next, EXIT.passed, JSON.stringify(world.last()));
  assert.notEqual(world.last().green, first);
  assert.equal(starts(), count * 2);
  assert.equal(listings() - beforeClone, 1);
  assert.equal(service.advances().length, 2);
});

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
  const command = `observe --repository ${world.work} --fetch --github-repository ${NAME} --github-pull-request ${row.number} --git ${program} --gh ${target.gh}`;
  // The decision was written before. What the run inherits has tests of its own (collection.test.ts).
  assert.deepEqual([exit, started], [EXIT.passed, [{ written: 'merged', command }]]);
  const failing = host(() => {
    throw new Error('no process can start');
  });
  assert.equal(await deliverProject(failing, target), EXIT.passed);
  const { outcome, green } = JSON.parse(world.world.lines.at(-1)!);
  assert.deepEqual([outcome, green], ['merged', line.green]);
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
