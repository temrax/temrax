import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { checkSubmodules, isWorkingTreeClean, writeReadOnlyTree } from '@temrax/verify';
import type { ContractHead } from '@temrax/schema/verify';
import { addCheckout, removeCheckout } from '@temrax/vcs-github';
import { confirm } from '../src/verify-confirm.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
import { APPROVE, CONTRACT, verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

function commit(root: string, file: string, text: string) {
  writeFileSync(join(root, file), text);
  git(root, ['add', '--', file]);
  git(root, ['commit', '-qm', 'Record test input']);
  return git(root, ['rev-parse', 'HEAD']);
}
function link(root: string, path: string, name: string) {
  git(root, ['add', '--', path]);
  const head = commit(
    root,
    '.gitmodules',
    `[submodule "${name}"]\n path = ${path}\n url = https://example.invalid/${name}.git\n`,
  );
  git(root, ['submodule', 'absorbgitdirs', '--', path]);
  git(root, ['submodule', 'init', '--', path]);
  return head;
}
function project(t: TestContext, text = 'inner\n', linked = false) {
  const w = verifyWorld(t);
  const root = linked ? join(w.root, 'linked') : w.repository;
  if (linked) git(w.repository, ['worktree', 'add', '--detach', root, 'HEAD']);
  const child = join(root, 'libs', 'engine');
  const leaf = join(child, 'src', 'units');
  mkdirSync(leaf, { recursive: true });
  for (const dir of [child, leaf]) git(dir, ['init', '-q', '-b', 'main']);
  const inner = commit(leaf, 'data.txt', text);
  const outer = link(child, 'src/units', 'math');
  const base = link(root, 'libs/engine', 'alias');
  const head = commit(root, 'project.ts', 'export const answer = 42;\n');
  const pins = [
    { path: 'libs/engine', commit: outer },
    { path: 'libs/engine/src/units', commit: inner },
  ];
  const target = { repository: root, git: gitPath() };
  let starts = 0;
  const host = {
    ...w.host,
    execution: (slot: string) => {
      starts++;
      return basename(slot) === 'adapter' ? adapter : w.host.execution(slot);
    },
  };
  const plan = async () => {
    starts = 0;
    const args = w.shared().map((s) => (s === w.base ? base : s === w.repository ? root : s));
    const exit = await run(['verify', 'plan', ...args], host);
    return { exit, answer: w.line(), starts };
  };
  return { w, root, child, leaf, base, head, pins, target, plan };
}

test('two unchanged pins with different store names are clean and named by the plan', async (t) => {
  const p = project(t);
  assert.equal(git(p.root, ['status', '--porcelain']), '');
  const { exit, answer } = await p.plan();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.deepEqual(answer.submodules, p.pins);
  assert.equal(await isWorkingTreeClean(p.target, p.head), true);
  appendFileSync(join(p.leaf, 'data.txt'), 'changed\n');
  assert.equal(await isWorkingTreeClean(p.target, p.head), false);
  const changed = await p.plan();
  assert.equal(changed.exit, EXIT.domainBlocked);
  assert.equal(changed.starts, 0);
  assert.deepEqual(changed.answer.detail.submodules, ['libs/engine/src/units']);
  assert.match(changed.answer.detail.hint, /changes/u);
});

test('the three private checkouts contain the named objects, even from a linked worktree', async (t) => {
  const p = project(t, 'inner\n', true);
  const see = async (root: string, head: string, queue = false) => {
    const path = join(root, 'libs/engine/src/units/data.txt');
    assert.equal(readFileSync(path, 'utf8'), 'inner\n');
    const check = await checkSubmodules(p.target, head, p.base, { copy: root });
    assert.equal(check.issue, null, JSON.stringify(check));
    assert.deepEqual(check.pins, p.pins);
    const target = { ...p.target, repository: root, moduleSource: p.root };
    if (!queue) assert.equal(await isWorkingTreeClean(target, head), true);
    appendFileSync(path, 'changed\n');
    if (queue) assert.ok((await checkSubmodules(p.target, head, p.base, { copy: root })).issue);
    else assert.equal(await isWorkingTreeClean(target, head), false);
    assert.equal(readFileSync(join(p.leaf, 'data.txt'), 'utf8'), 'inner\n');
  };
  const plan = await p.plan();
  assert.equal(plan.exit, EXIT.passed, JSON.stringify(plan.answer));
  const queue = join(p.w.root, 'queue');
  const written = await writeReadOnlyTree(p.target, p.head, queue, p.base);
  assert.equal(typeof written, 'number', JSON.stringify(written));
  await see(queue, p.head, true);
  const receipt = await confirm(
    p.w.host,
    { ...p.target, base: p.base, head: p.head, contract: CONTRACT as unknown as ContractHead },
    async (_host, checkout, merge) => {
      await see(checkout.repository, merge.commit);
      return EXIT.passed;
    },
  );
  assert.equal(receipt, EXIT.passed);
  const gate = join(p.w.root, 'gate');
  try {
    await addCheckout(p.target, p.head, gate);
    const { issue } = await checkSubmodules(p.target, p.head, p.base, { output: gate });
    assert.equal(issue, null);
    await see(gate, p.head);
  } finally {
    await removeCheckout(p.target, gate);
  }
});

test('submodule states give one next step before a test starts', async (t) => {
  const p = project(t);
  const check = async (pattern: RegExp) => {
    const { exit, starts, answer } = await p.plan();
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
    assert.equal(starts, 0);
    assert.equal(answer.reason, 'unsupported_submodule');
    assert.deepEqual(answer.detail.submodules, ['libs/engine/src/units']);
    assert.match(answer.detail.hint, pattern);
  };
  git(p.leaf, ['config', 'notes.displayRef', 'refs/notes/example']);
  await check(/settings/u);
  git(p.leaf, ['config', '--unset', 'notes.displayRef']);
  writeFileSync(join(p.leaf, 'ordinary.txt'), 'new\n');
  await check(/changes/u);
  git(p.leaf, ['add', 'ordinary.txt']);
  await check(/changes/u);
  git(p.leaf, ['commit', '-qm', 'Next child']);
  await check(/required commit/u);
  git(p.child, ['add', 'src/units']);
  git(p.child, ['commit', '-qm', 'Advance inner']);
  git(p.root, ['add', 'libs/engine']);
  git(p.root, ['commit', '-qm', 'Advance module']);
  const moved = await p.plan();
  assert.equal(moved.exit, EXIT.domainBlocked);
  assert.equal(moved.starts, 0);
  assert.deepEqual(moved.answer.detail.submodules, ['libs/engine']);
  assert.match(moved.answer.detail.hint, /unchanged/u);
});

test('a committed LFS pointer is identified in its own submodule', async (t) => {
  const p = project(
    t,
    'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 120\n',
  );
  const { answer, exit, starts } = await p.plan();
  assert.equal(exit, EXIT.domainBlocked);
  assert.equal(starts, 0);
  assert.deepEqual(answer.detail.submodules, ['libs/engine/src/units']);
  assert.match(answer.detail.hint, /Git LFS/u);
});

test('missing initialization and missing pinned objects are named with a recovery step', async (t) => {
  const p = project(t);
  const copy = join(p.w.root, 'empty');
  git(p.root, ['worktree', 'add', '--detach', copy, p.head]);
  const empty = await checkSubmodules({ ...p.target, repository: copy }, p.head, p.base);
  assert.deepEqual(empty.issue?.submodules, ['libs/engine']);
  assert.match(empty.issue!.hint, /git submodule update --init --recursive --checkout/u);
  const missing = 'd'.repeat(40);
  git(p.root, ['update-index', '--cacheinfo', '160000,' + missing + ',libs/engine']);
  git(p.root, ['commit', '-qm', 'A commit still on another computer']);
  const head = git(p.root, ['rev-parse', 'HEAD']);
  const result = await checkSubmodules(p.target, head, head);
  assert.deepEqual(result.issue?.submodules, ['libs/engine']);
  assert.ok(result.issue!.hint.includes(missing));
  assert.match(result.issue!.hint, /git submodule update/u);
});

test('verification counts the clean project and refuses reuse after a nested change', async (t) => {
  const p = project(t);
  const args = p.w.shared().map((x) => (x === p.w.base ? p.base : x));
  const approval = await run(['verify', 'approve', ...args, ...APPROVE], p.w.host);
  assert.equal(approval, EXIT.passed, JSON.stringify(p.w.line()));
  assert.deepEqual(p.w.line().submodules, p.pins);
  const verify = ['verify', 'run', ...args, '--approval', p.w.line().approval];
  const first = await run(verify, p.w.host);
  assert.equal(first, EXIT.passed, JSON.stringify(p.w.line()));
  assert.deepEqual(p.w.line().submodules, p.pins);
  assert.ok(p.w.line().green);
  appendFileSync(join(p.leaf, 'data.txt'), 'pending\n');
  assert.equal(await run(verify, p.w.host), EXIT.domainBlocked);
  assert.deepEqual(p.w.line().detail.submodules, ['libs/engine/src/units']);
  assert.equal(p.w.line().green, undefined);
});
