// `temrax verify run` end to end on converted line endings in the checkout. The clean-project and
// foreign-file checks are in verify-run-checkout-clean.test.ts; the other runs are in
// verify-run.test.ts, the shared fixtures in support/verify.ts. No network, no port; every name and
// value is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readTelemetryRecord, verifyResultSource } from '@temrax/telemetry';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('verify accepts a real CRLF clone and records the precise reason for a later refusal', async (t) => {
  const world = verifyWorld(t, {
    schemaVersion: 4,
    evidence: { verify: { effectLevel: 'required' } },
  });
  const clone = join(world.root, 'converted');
  const system = join(world.root, 'system.gitconfig');
  writeFileSync(system, '[core]\n autocrlf = true\n');
  for (const key of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  delete process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_SYSTEM = system;
  process.env.GIT_CONFIG_GLOBAL = join(world.root, 'no-global');
  const git = (...args: string[]) =>
    execFileSync(gitPath(), args, {
      encoding: 'utf8',
    }).trim();
  git('clone', '--quiet', '--no-local', world.repository, clone);
  assert.match(
    git('-C', clone, 'config', '--show-scope', '--get', 'core.autocrlf'),
    /^system\s+true$/u,
  );
  assert.equal(git('-C', clone, 'rev-parse', 'HEAD'), world.candidate);
  assert.equal(git('-C', clone, 'status', '--porcelain'), '');
  assert.match(git('-C', clone, 'ls-files', '--eol', '--', 'test/a.test.mjs'), /^i\/lf\s+w\/crlf/u);
  const snapshot = () =>
    [
      ...git('-C', clone, 'ls-files', '-z').split('\0').filter(Boolean),
      '.git/config',
      '.git/index',
    ].map((path) => readFileSync(join(clone, path)));
  const before = snapshot();
  const args = world.shared();
  args[args.indexOf('--repository') + 1] = clone;
  assert.equal(await run(['verify', 'approve', ...args, ...APPROVE], world.host), EXIT.passed);
  const approval = world.line().approval;
  const verify = () => run(['verify', 'run', ...args, '--approval', approval], world.host);
  const file = join(clone, 'test/a.test.mjs');
  const checkedOut = readFileSync(file, 'utf8');
  assert.match(checkedOut, /\r\n/u);
  assert.equal(await verify(), EXIT.passed, JSON.stringify(world.line().admission));
  const clean = world.line();
  assert.equal(clean.outcome, 'passed');
  assert.ok(clean.green);
  assert.equal(clean.hint, undefined);
  assert.equal(clean.admission, null);
  assert.equal(git('-C', clone, 'rev-parse', 'HEAD'), world.candidate);
  const tree = git('-C', world.repository, 'rev-parse', 'HEAD^{tree}');
  const stored = parseVerifyResult(readFileSync(clean.resultFile, 'utf8'));
  assert.deepEqual(
    [stored.schemaVersion, stored.verdict, stored.candidate, stored.tree],
    [1, 'passed', world.candidate, tree],
  );
  assert.deepEqual(snapshot(), before);

  assert.equal(git('-C', clone, 'status', '--porcelain'), '');
  const mixed = checkedOut.replace('\r\n', '\n');
  assert.match(mixed, /\r\n/u);
  writeFileSync(file, mixed);
  git('-C', clone, 'add', '--', 'test/a.test.mjs');
  assert.equal(git('-C', clone, 'status', '--porcelain'), '');
  assert.equal(await verify(), EXIT.passed, JSON.stringify(world.line().admission));
  assert.equal(readFileSync(file, 'utf8'), mixed);
  for (const [changed, reason] of [
    [mixed, 'dirty_tree_line_endings'],
    ['// changed\r\n' + checkedOut, 'dirty_tree'],
  ] as const) {
    if (changed === mixed) git('-C', clone, 'config', 'core.autocrlf', 'false');
    else writeFileSync(file, changed);
    assert.equal(await verify(), EXIT.domainBlocked);
    if (changed === mixed) git('-C', clone, 'config', '--unset', 'core.autocrlf');
    const refused = world.line();
    const bytes = readFileSync(refused.resultFile);
    const saved = parseVerifyResult(bytes.toString('utf8'));
    assert.deepEqual(
      [saved.candidate, saved.base, saved.tree],
      [world.candidate, world.base, tree],
    );
    assert.deepEqual(
      readFileSync(join(world.state, 'evidence', refused.recorded.slice(0, 2), refused.recorded)),
      bytes,
    );
    const outcomes = readTelemetryRecord(
      verifyResultSource,
      { bytes },
      { stream: 'operational', observedAt: '2030-01-01T00:00:00Z', context: { delivery: 'TOY.1' } },
    );
    assert.equal(outcomes.length, 1);
    const observed = JSON.parse(outcomes[0]!);
    assert.deepEqual(
      [observed.kind, observed.source.formatVersion, observed.payload.status],
      ['verification_outcome', '2', 'blocked'],
    );
    assert.deepEqual(
      [refused.admission.reason, refused.reason, saved.reason],
      [reason, reason, reason],
    );
    assert.deepEqual(
      [saved.schemaVersion, saved.verdict, saved.plan.bound, refused.green],
      [2, 'blocked', false, null],
    );
    assert.deepEqual(refused.obligations, []);
    assert.equal(refused.stopped, 'admission');
    assert.doesNotMatch(JSON.stringify(refused), /git clone -c core\.autocrlf=false/u);
    if (reason === 'dirty_tree_line_endings')
      assert.match(refused.hint, /Line endings.*git ls-files --eol/u);
    else {
      assert.match(refused.hint, /"test\/a\.test\.mjs"/u);
      assert.match(refused.hint, /git status.*run the same command again/u);
    }
  }
  assert.equal(
    await run(['verify', 'approve', ...world.shared(), ...APPROVE], world.host),
    EXIT.passed,
  );
  assert.equal(
    await run(
      ['verify', 'run', ...world.shared(), '--approval', world.line().approval],
      world.host,
    ),
    EXIT.passed,
  );
  assert.equal(world.line().outcome, 'passed', JSON.stringify(world.line().admission));
  assert.equal(world.line().hint, undefined);
  assert.deepEqual(world.line().counts, clean.counts);
});
