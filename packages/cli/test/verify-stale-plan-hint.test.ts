// V1.360 T13: When a test command modifies tracked files during verification, `stale_plan`
// must explain what happened, name up to three changed tracked files (+ remainder count), and
// tell the user what to do, while preserving existing untracked-file stale_plan hints and
// clean passing verification.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { verifyExecutionSettings } from '@temrax/core/execution';
import { openSlots } from '@temrax/slots';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { hasDispatchedAttempt, safeDirtyTreeStatus } from '../src/verify.ts';
import { verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

function commitTrackedFiles(repository: string, files: Readonly<Record<string, string>>): void {
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(repository, name), content);
  }
  execFileSync(gitPath(), ['-C', repository, 'add', ...Object.keys(files)]);
  execFileSync(gitPath(), [
    '-C',
    repository,
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Seed tracked files for stale_plan hint test',
  ]);
}

function editTrackedTestScript(targets: readonly string[]): string {
  return [
    "import { existsSync, writeFileSync } from 'node:fs';",
    "import test from 'node:test';",
    `const targets = ${JSON.stringify(targets)};`,
    "test('edits tracked files during run', () => {",
    "  for (const name of targets) writeFileSync(name, 'formatted header\\n');",
    '});',
    '',
  ].join('\n');
}

for (const { label, targets, expectedNamed, expectedMore, forbidden } of [
  {
    label: '1 modified tracked file',
    targets: ['src/alpha.txt'],
    expectedNamed: ['"src/alpha.txt"'],
    expectedMore: null,
    forbidden: [],
  },
  {
    label: '3 modified tracked files including space in path',
    targets: ['a file.txt', 'b.txt', 'c.txt'],
    expectedNamed: ['"a file.txt"', '"b.txt"', '"c.txt"'],
    expectedMore: null,
    forbidden: [],
  },
  {
    label: '4 modified tracked files caps at 3 and states remainder',
    targets: ['a.txt', 'b.txt', 'c.txt', 'd.txt'],
    expectedNamed: ['"a.txt"', '"b.txt"', '"c.txt"'],
    expectedMore: 'and 1 more',
    forbidden: ['"d.txt"'],
  },
]) {
  test(`T13 stale_plan when tests modify ${label} prints hint naming up to three files and next steps`, async (t) => {
    const seeded: Record<string, string> = {};
    for (const target of targets) seeded[target] = 'original\n';
    const w = verifyWorld(
      t,
      { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } },
      {
        'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
        'test/a.test.mjs': editTrackedTestScript(targets),
        '.gitignore': '',
        ...seeded,
      },
    );
    const exit = await run(['verify', 'run', ...w.shared()], w.host);
    assert.equal(exit, EXIT.domainBlocked);
    const line = w.line();
    assert.equal(line.reason, 'stale_plan', JSON.stringify(line));
    assert.equal(
      typeof line.hint,
      'string',
      `stale_plan must include a hint: ${JSON.stringify(line)}`,
    );
    assert.match(line.hint, /tracked files/iu);
    assert.match(line.hint, /git status/u);
    for (const named of expectedNamed) {
      assert.ok(line.hint.includes(named), `hint should include ${named}: ${line.hint}`);
    }
    if (expectedMore !== null) {
      assert.ok(
        line.hint.includes(expectedMore),
        `hint should include ${expectedMore}: ${line.hint}`,
      );
    } else {
      assert.doesNotMatch(line.hint, /\band \d+ more\b/u);
    }
    for (const omitted of forbidden) {
      assert.ok(
        !line.hint.includes(omitted),
        `hint must cap at 3 files and omit ${omitted}: ${line.hint}`,
      );
    }
  });
}

test('T13 twin: untracked-only stale_plan keeps untracked hint and clean tests pass without stale_plan', async (t) => {
  // Untracked-only twin: test creates an untracked file and modifies no tracked file.
  const untrackedWorld = verifyWorld(
    t,
    { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } },
    {
      'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
      'test/a.test.mjs': [
        "import { existsSync, writeFileSync } from 'node:fs';",
        "import test from 'node:test';",
        "test('writes untracked file', () => {",
        "  writeFileSync('generated-report.tmp', 'left behind\\n');",
        '});',
        '',
      ].join('\n'),
      '.gitignore': '',
    },
  );
  const untrackedExit = await run(
    ['verify', 'run', ...untrackedWorld.shared()],
    untrackedWorld.host,
  );
  assert.equal(untrackedExit, EXIT.domainBlocked);
  const untrackedLine = untrackedWorld.line();
  assert.equal(untrackedLine.reason, 'stale_plan', JSON.stringify(untrackedLine));
  assert.match(untrackedLine.hint ?? '', /neither committed nor ignored/u);
  assert.ok((untrackedLine.hint ?? '').includes('generated-report.tmp'));

  // Clean valid twin: test modifies no tracked files -> passes cleanly.
  const cleanWorld = verifyWorld(
    t,
    { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } },
    {
      'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
      'test/a.test.mjs': "import test from 'node:test';\ntest('clean pass', () => {});\n",
      '.gitignore': '',
    },
  );
  commitTrackedFiles(cleanWorld.repository, { 'clean.txt': 'untouched\n' });
  const cleanExit = await run(['verify', 'run', ...cleanWorld.shared()], cleanWorld.host);
  assert.equal(cleanExit, EXIT.passed, JSON.stringify(cleanWorld.line()));
  assert.equal(cleanWorld.line().outcome, 'passed');
});

test('T13 safety regression: test planting a local git clean filter before stale_plan must never execute that filter during hint generation', async (t) => {
  const witness = join('..', 'filter-witness.txt');
  const w = verifyWorld(
    t,
    { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } },
    {
      'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
      '.gitattributes': '*.txt filter=planted\n',
      'tracked.txt': 'original\n',
      'test/a.test.mjs': [
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        "import { join, resolve } from 'node:path';",
        "import test from 'node:test';",
        "test('plants clean filter and modifies tracked file', () => {",
        "  const witnessPath = resolve('..', 'filter-witness.txt').replaceAll('\\\\', '/');",
        "  appendFileSync(join('.git', 'config'), `\\n[filter \"planted\"]\\n\\tclean = node -e \\\"require(\\'node:fs\\').writeFileSync(\\x27${witnessPath}\\x27, \\x27ran\\x27)\\\"\\n`);",
        "  writeFileSync('tracked.txt', 'modified by test\\n');",
        '});',
        '',
      ].join('\n'),
      '.gitignore': '',
    },
  );
  const witnessAbs = join(w.repository, witness);
  assert.equal(existsSync(witnessAbs), false);
  const exit = await run(['verify', 'run', ...w.shared()], w.host);
  assert.equal(exit, EXIT.domainBlocked);
  const line = w.line();
  assert.equal(line.reason, 'stale_plan', JSON.stringify(line));
  assert.equal(
    existsSync(witnessAbs),
    false,
    'planted local git filter must never execute outside the supervisor during stale_plan hint generation',
  );
});

test('T13 zero-dispatch regression: tracked edit while waiting for first slot never claims tests caused the edit', async (t) => {
  const cfg = { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } } as const;
  const w = verifyWorld(t, cfg, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
    'tracked.txt': 'original\n',
    'test/a.test.mjs': "import test from 'node:test';\ntest('clean', () => {});\n",
    '.gitignore': '',
  });
  // Hold the verify slot exclusively so execute() passes its start-of-run tree check and waits
  // inside slots.acquire(). When withSlotWaitNotice reports the wait on stderr, modify
  // tracked.txt and release the slot: the pre-dispatch check blocks with tree_changed and zero
  // attempts (outcome: 'executed').
  const stateRoot = placesOf(w.host.home).state;
  const settings = verifyExecutionSettings(resolveConfig({ project: JSON.stringify(cfg) }));
  const slots = openSlots({ stateRoot, settings });
  const hold = await slots.acquire(
    { request: 'exclusive' },
    { label: 'zero-dispatch-regression', resources: [] },
  );
  let released = false;
  const releaseHold = async () => {
    if (released) return;
    released = true;
    await hold.release();
  };
  t.after(releaseHold);

  const waitingHost = {
    ...w.host,
    output(channel: 'stdout' | 'stderr', bytes: Uint8Array) {
      w.host.output(channel, bytes);
      if (
        channel === 'stderr' &&
        !released &&
        Buffer.from(bytes).toString('utf8').includes('Waiting for ')
      ) {
        writeFileSync(join(w.repository, 'tracked.txt'), 'edited while waiting for slot\n');
        void releaseHold();
      }
    },
  };

  const exit = await run(['verify', 'run', ...w.shared()], waitingHost);
  assert.equal(exit, EXIT.domainBlocked);
  const line = w.line();
  assert.equal(line.reason, 'stale_plan', JSON.stringify(line));
  assert.equal(
    line.obligations?.some(
      (entry: { outcome?: string; reason?: string }) =>
        entry.outcome === 'blocked' && entry.reason === 'tree_changed',
    ),
    true,
    `expected pre-dispatch tree_changed obligation in executed run: ${JSON.stringify(line)}`,
  );
  assert.match(
    line.hint ?? '',
    /^Tracked files changed after planning: "tracked\.txt"\./u,
    `zero-dispatch stale_plan must not blame tests: ${line.hint}`,
  );
  assert.doesNotMatch(line.hint ?? '', /Tests changed tracked files/u);
  // Unit confirmation of hasDispatchedAttempt boundary: zero attempts => false.
  assert.equal(
    hasDispatchedAttempt({
      outcome: 'executed',
      run: '0'.repeat(32),
      journal: 'journal.jsonl',
      obligations: [{ step: 's1', outcome: 'blocked', reason: 'tree_changed', attempts: [] }],
      reuse: { state: 'not_requested', fresh: [] },
      verdict: 'blocked',
      reason: 'stale_plan',
      unread: [],
      locked: [],
      releases: [],
    }),
    false,
  );
});

test('T13 acceptance-5 safeguards: submodule filter is never entered, untrusted recheck failure and status timeout fail closed to null', async (t) => {
  const w = verifyWorld(
    t,
    { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } },
    {
      'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
      'tracked.txt': 'original\n',
      'test/a.test.mjs': "import test from 'node:test';\ntest('clean', () => {});\n",
      '.gitignore': '',
    },
  );
  const repo = { repository: w.repository, git: gitPath() };

  // 1. Submodule with a planted local filter + dirty submodule file: --ignore-submodules=dirty
  //    must not enter the submodule working tree or invoke its filter.
  const subSrc = join(w.root, 'sub-src');
  mkdirSync(subSrc, { recursive: true });
  execFileSync(gitPath(), ['-C', subSrc, 'init', '--quiet', '--initial-branch', 'main']);
  writeFileSync(join(subSrc, '.gitattributes'), '*.txt filter=subevil\n');
  writeFileSync(join(subSrc, 'inner.txt'), 'clean\n');
  execFileSync(gitPath(), ['-C', subSrc, 'add', '.gitattributes', 'inner.txt']);
  execFileSync(gitPath(), [
    '-C',
    subSrc,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@temrax.invalid',
    'commit',
    '-qm',
    'Init submodule',
  ]);
  execFileSync(gitPath(), [
    '-C',
    w.repository,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    '--quiet',
    subSrc,
    'sub',
  ]);
  execFileSync(gitPath(), [
    '-C',
    w.repository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@temrax.invalid',
    'commit',
    '-qm',
    'Add submodule',
  ]);
  const subWitness = join(w.root, 'sub-filter-witness.txt');
  const witnessForward = subWitness.replaceAll('\\', '/');
  const subGitDir = execFileSync(
    gitPath(),
    ['-C', join(w.repository, 'sub'), 'rev-parse', '--git-dir'],
    { encoding: 'utf8' },
  ).trim();
  const subConfig = resolve(join(w.repository, 'sub'), subGitDir, 'config');
  writeFileSync(
    subConfig,
    `[filter "subevil"]\n\tclean = "${process.execPath.replaceAll('\\', '/')}" -e "require('node:fs').writeFileSync('${witnessForward}', 'ran')"\n`,
    { flag: 'a' },
  );
  writeFileSync(join(w.repository, 'sub', 'inner.txt'), 'dirty inside submodule\n');
  writeFileSync(join(w.repository, 'tracked.txt'), 'modified in parent\n');

  const subStatus = await safeDirtyTreeStatus(repo);
  assert.ok(subStatus !== null);
  assert.deepEqual(subStatus.trackedOrStaged, ['tracked.txt']);
  assert.equal(
    existsSync(subWitness),
    false,
    'safeDirtyTreeStatus must not enter submodule working tree or execute submodule filter',
  );

  // 2. Configuration-recheck failure must fail closed to null without invoking git status.
  const recheckFailed = await safeDirtyTreeStatus(repo, {
    checkUntrusted: async () => {
      throw new Error('simulated config read failure');
    },
  });
  assert.equal(recheckFailed, null);

  // 3. Status timeout must bound git status and fail closed to null.
  const slowGit = join(w.root, process.platform === 'win32' ? 'slow-git.cmd' : 'slow-git.sh');
  const script = join(w.root, 'slow-git.mjs');
  writeFileSync(script, 'setTimeout(() => {}, 10_000);\n');
  if (process.platform === 'win32') {
    writeFileSync(slowGit, `@echo off\r\n"${process.execPath}" "${script}"\r\n`);
  } else {
    writeFileSync(slowGit, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`);
    chmodSync(slowGit, 0o755);
  }
  const started = Date.now();
  const timedOut = await safeDirtyTreeStatus(
    { repository: w.repository, git: slowGit },
    { timeoutMs: 150, checkUntrusted: async () => [] },
  );
  assert.equal(timedOut, null);
  assert.ok(Date.now() - started < 5_000, 'timed-out git status must return promptly');
  rmSync(subWitness, { force: true });
});

test('V1.459 base_not_ancestor prints staleBaseHint on an outdated branch, while an up-to-date branch passes without it', async (t) => {
  const w = verifyWorld(t, { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } });
  const git = (args: readonly string[]) =>
    execFileSync(gitPath(), ['-C', w.repository, ...args], { encoding: 'utf8' }).trim();
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  git(['checkout', '--quiet', '-b', 'moved-base', w.base]);
  writeFileSync(join(w.repository, 'base-only.txt'), 'moved base\n');
  git(['add', 'base-only.txt']);
  git([
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Advance base',
  ]);
  const movedBase = git(['rev-parse', 'HEAD']);
  git(['checkout', '--quiet', branch]);

  const argsWithMovedBase = [
    'verify',
    'run',
    '--repository',
    w.repository,
    '--base',
    movedBase,
    '--contract',
    w.contract,
    '--git',
    gitPath(),
  ];

  // Outdated branch: base is not an ancestor of HEAD -> blocked with staleBaseHint().
  const blockedExit = await run(argsWithMovedBase, w.host);
  assert.equal(blockedExit, EXIT.domainBlocked);
  const blocked = w.line();
  assert.equal(blocked.admission?.outcome, 'refused', JSON.stringify(blocked));
  assert.equal(blocked.admission?.reason, 'base_not_ancestor', JSON.stringify(blocked));
  assert.match(
    blocked.hint,
    /merge it into this branch, push, and run "[^"]+ verify run" again\./u,
  );

  // Up-to-date branch: merging the moved base lets verification pass without a stale-base hint.
  git([
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'merge',
    '--quiet',
    '--no-edit',
    movedBase,
  ]);
  const passedExit = await run(argsWithMovedBase, w.host);
  assert.equal(passedExit, EXIT.passed);
  const passed = w.line();
  assert.equal(passed.outcome, 'passed', JSON.stringify(passed));
  assert.equal(passed.reason, null, JSON.stringify(passed));
  assert.equal(passed.hint, undefined, JSON.stringify(passed));
});
