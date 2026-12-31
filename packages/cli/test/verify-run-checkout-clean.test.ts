// `temrax verify run` end to end on a project that stays clean after its first runs and files that
// block admission. The CRLF checkout checks are in verify-run-checkout.test.ts; the other runs are
// in verify-run.test.ts, the shared fixtures in support/verify.ts. No network, no port; every name
// and value is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('two first runs keep a new Node project clean and foreign files still block admission', async (t) => {
  const w = verifyWorld(t, { schemaVersion: 7, evidence: { verify: { effectLevel: 'required' } } });
  const status = () =>
    execFileSync(
      gitPath(),
      ['-C', w.repository, 'status', '--porcelain', '--untracked-files=all', '--ignored'],
      { encoding: 'utf8' },
    ).trimEnd();
  const verify = () =>
    run(
      ['verify', 'run', '--repository', w.repository, '--base', w.base, '--git', gitPath()],
      w.host,
    );
  const exclude = () => readFileSync(join(w.repository, '.git', 'info', 'exclude'), { flag: 'r' });
  const original = existsSync(join(w.repository, '.git', 'info', 'exclude')) ? exclude() : null;
  assert.equal(status(), '');
  for (let i = 0; i < 2; i++) {
    assert.equal(await verify(), EXIT.passed, w.lines.at(-1));
    assert.equal(w.line().outcome, 'passed');
    assert.equal(w.line().counts.cases, 2);
    assert.match(w.line().green, /^[a-f0-9]{64}$/u);
    assert.equal(status(), '');
    assert.equal(existsSync(join(w.repository, '.temrax')), false);
    assert.equal(readFileSync(join(w.repository, '.gitignore'), 'utf8'), '');
    assert.deepEqual(
      existsSync(join(w.repository, '.git', 'info', 'exclude')) ? exclude() : null,
      original,
    );
  }
  // An empty folder that a build tool left is nothing that a commit could hold. A file in it counts.
  const left = join(w.repository, '.kotlin');
  mkdirSync(join(left, 'sessions'), { recursive: true });
  assert.equal(status(), '');
  assert.equal(await verify(), EXIT.passed, w.lines.at(-1));
  writeFileSync(join(left, 'sessions', 'one'), '');
  assert.equal(await verify(), EXIT.domainBlocked);
  assert.deepEqual([w.line().reason, w.line().hint], ['dirty_tree', cures.untracked(['.kotlin/'])]);
  rmSync(left, { recursive: true });
  // Five names are enough to find the cause.
  const six = ['1', '2', '3', '4', '5', '6'].map((name) => join(w.repository, `left-${name}`));
  for (const file of six) if (file !== six[2]) writeFileSync(file, '');
  mkdirSync(six[2]!);
  writeFileSync(join(six[2]!, 'file'), '');
  assert.equal(await verify(), EXIT.domainBlocked);
  assert.match(
    w.line().hint,
    /: "left-1", "left-2", "left-3\/", "left-4", "left-5" and 1 more\. Commit what belongs to your change, and add what a command left behind to \.gitignore/u,
  );
  assert.doesNotMatch(w.line().hint, /remove|delete/iu);
  for (const file of six) rmSync(file, { recursive: true });
  // A change of a tracked file is no entry beside the commit.
  const manifest = join(w.repository, 'package.json');
  const committed = readFileSync(manifest);
  writeFileSync(manifest, `${committed.toString()} `);
  assert.equal(await verify(), EXIT.domainBlocked);
  assert.equal(
    w.line().hint,
    'The working tree or index has uncommitted changes: "package.json". Run "git status", commit or discard your changes, and run the same command again.',
  );
  writeFileSync(manifest, committed);
  assert.equal(await verify(), EXIT.passed, JSON.stringify(w.line()));
  assert.equal(w.line().hint, undefined);
  for (const [path, named] of [
    ['notes.txt', 'notes.txt'],
    ['.temrax/reports/node.xml', '.temrax/'],
  ] as const) {
    const foreign = join(w.repository, path);
    mkdirSync(dirname(foreign), { recursive: true });
    writeFileSync(foreign, 'foreign');
    assert.equal(status(), '?? ' + path);
    assert.equal(await verify(), EXIT.domainBlocked);
    const answer = w.line();
    assert.equal(answer.hint, cures.untracked([named]));
    assert.deepEqual(answer.admission, { outcome: 'refused', reason: 'dirty_tree' });
    assert.equal(answer.reason, 'dirty_tree');
    assert.doesNotMatch(JSON.stringify(answer), /git clone -c core\.autocrlf=false/u);
    assert.equal(answer.stopped, 'admission');
    assert.deepEqual(answer.obligations, []);
    assert.equal(answer.green, null);
    const saved = parseVerifyResult(readFileSync(answer.resultFile, 'utf8'));
    assert.deepEqual(
      [saved.verdict, saved.reason, saved.plan.bound, saved.gateValid, saved.schemaVersion],
      ['blocked', 'dirty_tree', false, false, 2],
    );
    assert.equal(readFileSync(foreign, 'utf8'), 'foreign');
    assert.equal(status(), '?? ' + path);
    unlinkSync(foreign);
  }
});
