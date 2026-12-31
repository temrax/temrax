// `temrax verify run` end to end on the state of the checkout: converted line endings, a project that
// stays clean after its first runs, and files that block admission. The other runs are in
// verify-run.test.ts, the shared fixtures in support/verify.ts. No network, no port; every name and
// value is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { readTelemetryRecord, verifyResultSource } from '@temrax/telemetry';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('V1.119 items 3 and 4: verify run explains non-SHA --base and names up to three changed files on dirty_tree', async (t) => {
  const w = verifyWorld(t, { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } });
  for (const badValue of [
    'main',
    'origin/main',
    'HEAD',
    '1234567',
    'a'.repeat(39),
    'a'.repeat(41),
    'a'.repeat(63),
    'a'.repeat(65),
    'A'.repeat(40),
  ]) {
    const badBaseExit = await run(
      ['verify', 'run', '--repository', w.repository, '--base', badValue],
      w.host,
    );
    assert.equal(badBaseExit, EXIT.refused, badValue);
    const badBase = w.line();
    assert.equal(badBase.refusal, 'invalid_option', badValue);
    assert.match(
      badBase.message,
      /40 or 64 hex characters.*default branch.*git rev-parse origin\/<default-branch>/u,
      badValue,
    );
  }
  // Valid 64-character SHA-256 hex passes option parsing and reaches base_unresolved.
  const sha256Exit = await run(
    ['verify', 'run', '--repository', w.repository, '--base', 'a'.repeat(64)],
    w.host,
  );
  assert.equal(sha256Exit, EXIT.refused);
  assert.equal(w.line().refusal, 'base_unresolved');

  // Tracked modified files (including a path with spaces) list up to three paths via dirtyTreeHint
  // across exact boundaries (1, 3, 4, 5) even under poisoned user Git config with a sentinel fsmonitor.
  const tracked = ['a file.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'];
  for (const name of tracked) {
    writeFileSync(join(w.repository, name), 'initial\n');
  }
  execFileSync(gitPath(), ['-C', w.repository, 'add', ...tracked]);
  execFileSync(gitPath(), [
    '-C',
    w.repository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@temrax.invalid',
    'commit',
    '-qm',
    'Add tracked files for dirty_tree check',
  ]);
  assert.equal(await run(['verify', 'approve', ...w.shared(), ...APPROVE], w.host), EXIT.passed);
  const approval = w.line().approval;
  const monitorWitness = join(w.root, 'fsmonitor-ran');
  const monitorScript = join(w.root, 'fsmonitor.mjs');
  writeFileSync(
    monitorScript,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(monitorWitness)}, '1');\n`,
  );
  const poisonedCfg = join(w.root, 'poisoned.gitconfig');
  const forward = (file: string) => file.replaceAll('\\', '/');
  writeFileSync(
    poisonedCfg,
    `[status]\n\tshowUntrackedFiles = no\n[core]\n\tfsmonitor = "'${forward(process.execPath)}' '${forward(monitorScript)}'"\n`,
  );
  // Put the poisoned config in process.env (where gitEnvironment() reads from) and restore after.
  for (const key of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  delete process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = poisonedCfg;
  const poisonedHost = {
    ...w.host,
    environment: { ...w.host.environment, GIT_CONFIG_GLOBAL: poisonedCfg },
  };
  const checkDirtyCount = async (count: number, mustMatch: RegExp, mustNotMatch: RegExp) => {
    for (const [i, name] of tracked.entries()) {
      writeFileSync(join(w.repository, name), i < count ? 'dirty\n' : 'initial\n');
    }
    const dirtyExit = await run(
      ['verify', 'run', ...w.shared(), '--approval', approval],
      poisonedHost,
    );
    assert.equal(dirtyExit, EXIT.domainBlocked, `count=${count}`);
    const dirty = w.line();
    assert.equal(dirty.reason, 'dirty_tree', `count=${count}`);
    assert.match(dirty.hint, mustMatch, `count=${count}`);
    assert.doesNotMatch(dirty.hint, mustNotMatch, `count=${count}`);
    assert.match(dirty.hint, /git status.*run the same command again/u, `count=${count}`);
  };
  await checkDirtyCount(1, /"a file\.txt"/u, /and \d+ more|"b\.txt"/u);
  await checkDirtyCount(3, /"a file\.txt", "b\.txt", "c\.txt"/u, /and \d+ more|"d\.txt"/u);
  await checkDirtyCount(4, /"a file\.txt", "b\.txt", "c\.txt" and 1 more/u, /"d\.txt"/u);
  await checkDirtyCount(5, /"a file\.txt", "b\.txt", "c\.txt" and 2 more/u, /"d\.txt"|"e\.txt"/u);
  assert.equal(existsSync(monitorWitness), false, 'GIT_CONFIG_GLOBAL fsmonitor must never run');
  // Control: prove the sentinel fsmonitor trap IS live when an unisolated git status runs.
  execFileSync(gitPath(), ['-C', w.repository, 'status', '--porcelain'], { encoding: 'utf8' });
  assert.equal(existsSync(monitorWitness), true, 'unisolated git status must trigger sentinel');
  rmSync(monitorWitness, { force: true });

  // Also plant a checkout hook (.git/hooks/fsmonitor-watchman) referenced via global core.fsmonitor
  // and confirm dirty_tree listing never runs the checkout hook either.
  const hookWitness = join(w.root, 'hook-ran');
  const hookScript = join(w.root, 'hook.mjs');
  writeFileSync(
    hookScript,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(hookWitness)}, '1');\n`,
  );
  const hooksDir = join(w.repository, '.git', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const watchmanHook = join(hooksDir, 'fsmonitor-watchman');
  writeFileSync(
    watchmanHook,
    `#!/bin/sh\n"${forward(process.execPath)}" "${forward(hookScript)}"\n`,
  );
  if (process.platform !== 'win32') chmodSync(watchmanHook, 0o755);
  const hookCfg = join(w.root, 'poisoned-hook.gitconfig');
  writeFileSync(hookCfg, `[core]\n\tfsmonitor = "'${forward(watchmanHook)}'"\n`);
  process.env.GIT_CONFIG_GLOBAL = hookCfg;
  const hookHost = {
    ...w.host,
    environment: { ...w.host.environment, GIT_CONFIG_GLOBAL: hookCfg },
  };
  const hookExit = await run(['verify', 'run', ...w.shared(), '--approval', approval], hookHost);
  assert.equal(hookExit, EXIT.domainBlocked);
  assert.equal(w.line().reason, 'dirty_tree');
  assert.equal(existsSync(hookWitness), false, 'checkout fsmonitor hook must never run');
  // Control: unisolated git status invokes the planted checkout hook.
  execFileSync(gitPath(), ['-C', w.repository, 'status', '--porcelain'], { encoding: 'utf8' });
  assert.equal(existsSync(hookWitness), true, 'unisolated git status must trigger checkout hook');
  rmSync(hookWitness, { force: true });

  // Staged additions (A ) and staged renames (R ) with zero untracked files MUST use dirtyTreeHint
  // (3-path cap, "and 1 more", git status, run the same command again), NEVER untrackedCure (.gitignore).
  for (const name of tracked) {
    writeFileSync(join(w.repository, name), 'initial\n');
  }
  const stagedNew = ['s1.txt', 's2.txt', 's3.txt', 's4.txt'];
  for (const name of stagedNew) writeFileSync(join(w.repository, name), 'staged\n');
  execFileSync(gitPath(), ['-C', w.repository, 'add', ...stagedNew]);
  const stagedAddExit = await run(
    ['verify', 'run', ...w.shared(), '--approval', approval],
    poisonedHost,
  );
  assert.equal(stagedAddExit, EXIT.domainBlocked);
  const stagedAdd = w.line();
  assert.equal(stagedAdd.reason, 'dirty_tree');
  assert.match(stagedAdd.hint, /"s1\.txt", "s2\.txt", "s3\.txt" and 1 more/u);
  assert.doesNotMatch(stagedAdd.hint, /"s4\.txt"|neither committed nor ignored|\.gitignore/u);
  assert.match(stagedAdd.hint, /git status.*run the same command again/u);
  execFileSync(gitPath(), ['-C', w.repository, 'reset', '-q', '--', ...stagedNew]);
  for (const name of stagedNew) rmSync(join(w.repository, name));

  // Staged rename (R ) also uses dirtyTreeHint, never untrackedCure.
  execFileSync(gitPath(), ['-C', w.repository, 'mv', 'e.txt', 'e-renamed.txt']);
  const stagedRenameExit = await run(
    ['verify', 'run', ...w.shared(), '--approval', approval],
    poisonedHost,
  );
  assert.equal(stagedRenameExit, EXIT.domainBlocked);
  const stagedRename = w.line();
  assert.equal(stagedRename.reason, 'dirty_tree');
  assert.match(stagedRename.hint, /"e-renamed\.txt"/u);
  assert.doesNotMatch(stagedRename.hint, /neither committed nor ignored|\.gitignore/u);
  assert.match(stagedRename.hint, /git status.*run the same command again/u);
  execFileSync(gitPath(), ['-C', w.repository, 'mv', 'e-renamed.txt', 'e.txt']);

  // Untracked file under poisoned user config still reports via untrackedCure (5-path cap preserved).
  writeFileSync(join(w.repository, 'u file.txt'), 'untracked\n');
  const untrackedExit = await run(
    ['verify', 'run', ...w.shared(), '--approval', approval],
    poisonedHost,
  );
  assert.equal(untrackedExit, EXIT.domainBlocked);
  assert.equal(w.line().reason, 'dirty_tree');
  assert.equal(w.line().hint, cures.untracked(['u file.txt']));
});
