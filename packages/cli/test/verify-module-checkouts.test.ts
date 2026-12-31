import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { checkSubmodules, isWorkingTreeClean } from '@temrax/verify';
import { EXIT } from '../src/outcome.ts';
import { run } from '../src/cli.ts';
import { greenWorld, withGreen } from './support/gate-green.ts';
import { git } from './support/gate-world.ts';
import { verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';
import { prepare } from './support/verify-module.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('a checkout alias and the checkout itself agree on every pin', async (t) => {
  for (const child of [false, true]) {
    const w = verifyWorld(t);
    const { target, head, base } = prepare(w.repository, child);
    const alias = resolve(target.repository, '..', 'alias');
    symlinkSync(target.repository, alias, 'junction');
    const original = await checkSubmodules(target, head);
    assert.equal(original.issue, null);
    const roots = new Set([target.repository, alias]);
    if (process.platform === 'win32') {
      roots.add(target.repository.replace(/^[a-z]:/u, (s) => s.toUpperCase()));
      roots.add(target.repository.replace(/^[A-Z]:/u, (s) => s.toLowerCase()));
    }
    for (const repository of roots) {
      const through = { ...target, repository };
      assert.deepEqual(await checkSubmodules(through, head), original);
      assert.equal(await isWorkingTreeClean(through, head), true);
      const args = w
        .shared()
        .map((s) => (s === w.base ? base : s === w.repository ? repository : s));
      assert.equal(
        await run(['verify', 'plan', ...args], w.host),
        EXIT.passed,
        JSON.stringify(w.line()),
      );
      assert.deepEqual(w.line().submodules ?? [], original.pins);
    }
  }
});

test('the local gate reads the verified checkout beside a bare repository', async (t) => {
  for (const child of [false, true]) {
    const w = await greenWorld(t, 'required');
    const { base, head } = prepare(w.checkout, child);
    git(w.bare, ['update-ref', 'refs/heads/main', base, w.base]);
    git(w.bare, ['update-ref', 'refs/heads/second', head]);
    await w.vcs.openDraft({ id: 8, base, head });
    await w.vcs.ready(8);
    const verify = [
      'verify',
      'run',
      '--repository',
      w.checkout,
      '--base',
      base,
      '--git',
      gitPath(),
    ];
    assert.equal(await w.run(verify), EXIT.passed, JSON.stringify(w.last()));
    const args = withGreen(w, w.last().green);
    args.splice(args.indexOf('--contract'), 2);
    args[args.indexOf('--pull-request') + 1] = '8';
    assert.equal(await w.run(args), EXIT.passed, JSON.stringify(w.last()));
    assert.equal(w.main(), head);
  }
});
