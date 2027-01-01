import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { refusedBy } from '../src/git-version.ts';
import { checkRepositoryRoot } from '../src/init-advice.ts';
import { ownerAdvice } from '../src/project-owner.ts';
import { makeRepository } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

const foreign = "fatal: detected dubious ownership in repository at '/example/shop'\n";
const network = foreign + "'//server/share/shop' may refer to a non-local directory\n";

test('the advice names only what Git established about ownership', () => {
  assert.match(ownerAdvice(foreign)!, /confirm that your account owns/u);
  assert.match(ownerAdvice(network)!, /network drive/u);
  for (const text of [foreign, network]) {
    const advice = ownerAdvice(text + 'git config --global --add safe.directory /example/shop')!;
    assert.match(advice, /safe\.directory/u);
    assert.doesNotMatch(advice, /example|server|--global|git fsck/u);
  }
  assert.equal(ownerAdvice('fatal: not a git repository'), null);
  assert.equal(ownerAdvice('may refer to a non-local directory'), null);
  assert.equal(ownerAdvice(''), null);
});

test('setup and verification keep their refusal and explain the refused folder', (t) => {
  const { host, root } = makeHost(t);
  const repository = makeRepository(root, {});
  const git = gitPath();
  const query = t.mock.method(childProcess, 'execFileSync', () => {
    throw new Error('refused');
  });
  const diagnosis = t.mock.method(childProcess, 'spawnSync', () => ({
    status: 128,
    stderr: network,
  }));
  syncBuiltinESMExports();
  try {
    assert.throws(() => checkRepositoryRoot(host, repository), {
      code: 'checkout_refused',
      message: /network drive/u,
    });
    const error = refusedBy({ code: 'git_failed' }, git, 'verification refused', repository);
    assert.equal(error.code, 'git_failed');
    assert.match(error.message, /network drive/u);
  } finally {
    query.mock.restore();
    diagnosis.mock.restore();
    syncBuiltinESMExports();
  }
});
