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
      assert.match(refused.hint, /git status.*temrax verify run/u);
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
  // Git does not show an empty folder that a build tool left, but it counts.
  const left = join(w.repository, '.kotlin');
  mkdirSync(join(left, 'sessions'), { recursive: true });
  assert.equal(status(), '');
  assert.equal(await verify(), EXIT.domainBlocked);
  assert.deepEqual([w.line().reason, w.line().hint], ['dirty_tree', cures.untracked(['.kotlin/'])]);
  rmSync(left, { recursive: true });
  // Five names are enough to find the cause.
  const six = ['1', '2', '3', '4', '5', '6'].map((name) => join(w.repository, `left-${name}`));
  for (const file of six) if (file !== six[2]) writeFileSync(file, '');
  mkdirSync(six[2]!);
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
    'The working tree or index has uncommitted changes: "package.json". Run "git status", commit or discard your changes, and run temrax verify run again.',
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
    assert.match(dirty.hint, /git status.*temrax verify run/u, `count=${count}`);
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
  // (3-path cap, "and 1 more", git status, temrax verify run), NEVER untrackedCure (.gitignore).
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
  assert.match(stagedAdd.hint, /git status.*temrax verify run/u);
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
  assert.match(stagedRename.hint, /git status.*temrax verify run/u);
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
