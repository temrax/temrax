import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { repositoryHead, sha256, storeContract } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { setup, greenDigests } from './support/delivery.ts';
import { gitPath } from './support/world.ts';

test('delivery retries use the original result only for the matching contract', async (t) => {
  const { world, row, target, hostFor, onRead, service, listings } = await setup(t, 'counted');
  const host = hostFor([row]);
  const contract = { ...repositoryHead(), risks: ['other'] };
  assert.equal(contract.package, repositoryHead().package);
  await storeContract(
    { repository: world.work, git: gitPath(), ref: 'refs/temrax/contracts' },
    contract,
    [],
  );
  const file = world.world.file('other.json', JSON.stringify(contract));
  const location = ['--repository', world.work, '--git', gitPath(), '--base', row.base];
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8');
  const records = () => greenDigests(world.world.home);
  assert.equal(
    await run(['verify', 'run', ...location, '--contract', file], host),
    EXIT.passed,
    JSON.stringify(world.last()),
  );
  const other = world.last().green;
  assert.deepEqual(records(), [other]);
  const first = starts();
  assert.equal(first, 'S');
  assert.equal(listings(), 1);

  // Only the final read sees a changed base. Both attempts start on the same pair.
  const base = row.base;
  onRead(() => {
    row.base = 'd'.repeat(40);
  });
  let original: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    row.base = base;
    await assert.rejects(deliverProject(host, target), {
      code: 'pull_changed',
      message:
        /^The default branch main moved during verification\. .*fetch origin.*merge origin\/main.*push.*"temrax deliver" again/u,
    });
    assert.equal(service.advances().length, 0);
    assert.equal(starts(), 'SS');
    assert.equal(listings(), 2);
    const results = records();
    assert.equal(results.length, 2);
    original ??= results.find((record) => record !== other);
    assert.ok(original);
    assert.deepEqual(results.sort(), [other, original].sort());
  }
  row.base = base;
  // Another commit in the pull request is not the main branch.
  const { head } = row;
  onRead(() => {
    row.head = 'e'.repeat(40);
  });
  await assert.rejects(deliverProject(host, target), {
    code: 'pull_changed',
    message: 'The verified pull request changed. Start delivery again.',
  });
  row.head = head;
  onRead(() => {});
  assert.equal(await deliverProject(host, target), EXIT.passed, JSON.stringify(world.last()));
  assert.equal(world.last().outcome, 'merged');
  assert.equal(listings(), 2);
  assert.equal(world.last().green, original);
  assert.equal(service.advances().length, 1);
  assert.equal(starts(), first + first);

  // The second report counts only by its stored record. Without that record the tests run again.
  const evidence = join(world.world.home, '.temrax', 'state', 'verify', 'evidence');
  const stored = (key: string) => join(evidence, key.slice(0, 2), key);
  const read = (key: string) => JSON.parse(readFileSync(stored(key), 'utf8'));
  const { outputs } = read(read(original!).steps[0].record).receipt;
  const second = '.temrax/reports/node.results.json';
  assert.deepEqual(read(outputs).files, [[second, sha256('{}')]]);
  rmSync(stored(outputs));
  assert.equal(await deliverProject(host, target), EXIT.passed, JSON.stringify(world.last()));
  assert.notEqual(world.last().green, original);
  assert.equal(starts(), first + first + first);
  assert.equal(listings(), 3);
});
