import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import test from 'node:test';
import {
  checkOwnedFolder,
  createOwnedFolder,
  ownFolder,
} from '../../supervisor/src/windows/folders.ts';
import { checkPrivateFolder } from '../../supervisor/src/posix/compiler.ts';
import { inspect, share, useTemp } from '../../supervisor/test/support/work-root.ts';
import { run } from '../src/cli.ts';
import { checkLauncher } from '../src/doctor.ts';
import type { DoctorReport } from '../src/doctor.ts';
import { EXIT } from '../src/outcome.ts';
import { makeHost } from './support/world.ts';

const windows = process.platform === 'win32';
function fixture(t: test.TestContext) {
  const { host, home, temporary, lines } = makeHost(t, null);
  const root = join(home, '.temrax', 'state', 'tmp');
  const unchanged = useTemp(t, temporary);
  const slots: string[] = [];
  const cwds: string[] = [];
  const observed: typeof host = {
    ...host,
    execution(slot) {
      slots.push(slot);
      return async (input) => {
        cwds.push(input.cwd);
        return host.execution(slot)(input);
      };
    },
  };
  async function doctor(exit: number) {
    assert.equal(await run(['doctor'], observed), exit);
    unchanged();
    assert.deepEqual(readdirSync(temporary), []);
    return JSON.parse(lines.at(-1)!) as DoctorReport;
  }
  async function blocked() {
    const count = slots.length;
    assert.equal(await checkLauncher(observed), false);
    const report = await doctor(EXIT.domainBlocked);
    assert.equal(report.checks.find((c) => c.id === 'native.helper')?.status, 'blocked');
    assert.equal(report.checks.find((c) => c.id === 'native.launcher')?.status, 'not_run');
    assert.ok(report.checks.every((c) => c.reason !== 'end_unconfirmed'));
    assert.equal(slots.length, count);
    return report.operatorSteps.join(' ');
  }
  return { root, temporary, slots, cwds, doctor, blocked };
}

test('shared system temp is unused and changing the work ACL blocks the next launch', async (t) => {
  const { root, temporary, slots, cwds, doctor, blocked } = fixture(t);
  if (windows) ownFolder(temporary);
  const tempIntact = share(temporary);
  assert.equal(realpathSync.native(tmpdir()), temporary);
  const check = windows ? checkOwnedFolder : checkPrivateFolder;
  assert.throws(() => check(temporary));
  const passed = await doctor(EXIT.passed);
  for (const id of ['native.helper', 'native.launcher'])
    assert.equal(passed.checks.find((c) => c.id === id)?.status, 'passed');
  assert.ok(slots.length > 0 && cwds.length > 0);
  for (const slot of slots) assert.equal(dirname(dirname(dirname(slot))), root);
  for (const cwd of cwds) assert.equal(dirname(cwd), root);
  const entry = inspect(root);
  assert.ok(entry.owned && !entry.shared);
  check(root);
  assert.deepEqual(readdirSync(root), []);

  const intact = share(root);
  assert.throws(() => check(root));
  const step = await blocked();
  assert.ok(step.includes(root));
  assert.match(step, /write access by other accounts/u);
  assert.doesNotMatch(
    step,
    /elevated shell|belongs to the Administrators group|make yourself the owner/u,
  );
  intact();
  tempIntact();
  assert.deepEqual(readdirSync(root), []);
});

for (const link of ['state', 'tmp'])
  test('a redirected ' + link + ' is refused before creating anything through it', async (t) => {
    const { root, temporary, blocked } = fixture(t);
    const path = link === 'state' ? dirname(root) : root;
    const target = join(dirname(temporary), 'private-target');
    for (const folder of link === 'tmp' ? [target, dirname(root)] : [target]) {
      if (windows) createOwnedFolder(folder);
      else mkdirSync(folder, { mode: 0o700 });
      const entry = inspect(folder);
      assert.ok(entry.owned && !entry.shared);
    }
    symlinkSync(target, path, windows ? 'junction' : 'dir');
    const step = await blocked();
    assert.doesNotMatch(step, /write access by other accounts/u);
    assert.match(step, /redirected/u);
    assert.deepEqual(readdirSync(target), []);
  });

test('an existing foreign owner is never changed', { skip: !windows }, async (t) => {
  const { root, blocked } = fixture(t);
  mkdirSync(dirname(root));
  ownFolder(dirname(root));
  mkdirSync(root);
  const before = inspect(root);
  if (before.owned) return t.skip('Plain folders here are owned by the current user.');
  await blocked();
  assert.ok(inspect(root).permissions === before.permissions);
  assert.deepEqual(readdirSync(root), []);
});
