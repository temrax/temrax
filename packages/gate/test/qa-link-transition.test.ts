import assert from 'node:assert/strict';
import test from 'node:test';
import { qaBaseMoved, qaResults } from '../src/index.ts';
import { gateRepository } from './support/repository.ts';
import { configOf, received, roleResult } from './support/world.ts';

test('QA checks a referenced link at both ends of base movement, before and after integration', async (t) => {
  const file = 'src/display.ts';
  const dep = 'src/value.ts';
  const rules = {
    version: 8,
    required: [{ role: 'review', paths: [file] }],
    extra: { qa: { required: [{ role: 'qa', paths: ['src/'] }] } },
  } as const;
  const config = configOf(rules);
  const repo = gateRepository(t, {
    config: rules,
    baseFiles: { [dep]: 'real.ts', 'src/real.ts': 'export const value = 1;' },
    delivery: { [file]: "import './value.ts';" },
  });
  // Use real Git modes with identical bytes, without needing OS symlink privileges.
  const put = (parent: string, path: string, mode: string, blob: string) => {
    repo.run('read-tree', parent);
    repo.run('update-index', '--add', '--cacheinfo', mode, blob, path);
    return repo.run('commit-tree', repo.run('write-tree'), '-p', parent, '-m', 'Change entry');
  };
  const plain = '100644';
  const link = '120000';
  const blob = repo.run('rev-parse', repo.base + ':' + dep);
  const body = repo.run('rev-parse', repo.head + ':' + file);
  const feature = (base: string) => put(base, file, plain, body);
  const answers: unknown[] = [];
  for (const [from, to] of [
    [plain, link],
    [link, plain],
    [plain, plain],
  ] as const) {
    const bound = from === link ? put(repo.base, dep, link, blob) : repo.base;
    const next = put(
      bound,
      dep,
      to,
      from === to ? repo.run('rev-parse', repo.base + ':src/real.ts') : blob,
    );
    const plan = received(roleResult({ base: bound, head: bound }));
    const head = feature(bound);
    const stop = await qaBaseMoved(repo.git, { base: next, head }, bound, config);
    const result = async (candidate: string) => {
      const [entry] = await qaResults(
        repo.git,
        { base: next, head: candidate },
        config,
        plan.record.binding.request,
        [plan],
      );
      return entry?.validity.status;
    };
    answers.push([stop, await result(head), await result(feature(next))]);
  }
  assert.deepEqual(answers, [
    [true, 'stale', 'stale'],
    [true, 'stale', 'stale'],
    [false, 'effective', 'effective'],
  ]);
});

test('QA binds a direct link outside the role even when only its historical mode survives', async (t) => {
  const caller = 'src/app.ts';
  const dep = 'lib/link.ts';
  const rules = {
    version: 8,
    required: [{ role: 'review', paths: ['src/'] }],
    extra: { qa: { required: [{ role: 'qa', paths: ['src/'] }] } },
  } as const;
  const config = configOf(rules);
  const repo = gateRepository(t, {
    config: rules,
    baseFiles: { one: 'first.ts', two: 'second.ts' },
    delivery: { [caller]: "import '../lib/link.ts';" },
  });
  const first = repo.run('rev-parse', repo.base + ':one');
  const second = repo.run('rev-parse', repo.base + ':two');
  const app = repo.run('rev-parse', repo.head + ':' + caller);
  function commit(parent: string, path: string, mode: string, blob: string) {
    repo.run('read-tree', parent);
    if (mode) repo.run('update-index', '--add', '--cacheinfo', mode, blob, path);
    else repo.run('update-index', '--force-remove', path);
    return repo.run('commit-tree', repo.run('write-tree'), '-p', parent, '-m', 'Change entry');
  }
  const link = '120000',
    plain = '100644';
  const stale = [true, 'stale', 'stale'];
  const kept = [false, 'effective', 'effective'];
  for (const [path, from, to, content, expected] of [
    [dep, link, link, second, stale],
    [dep, plain, link, first, stale],
    [dep, link, plain, first, stale],
    [dep, link, '', first, stale],
    [dep, '', link, first, stale],
    ['lib', link, link, second, stale],
    [dep, plain, plain, second, kept],
    ['lib/other.ts', link, link, second, kept],
  ] as const) {
    const bound = from ? commit(repo.base, path, from, first) : repo.base;
    const base = commit(bound, path, to, content);
    const plan = received(roleResult({ base: bound, head: bound }));
    const feature = (parent: string) => commit(parent, caller, plain, app);
    const head = feature(bound);
    const status = async (candidate: string) => {
      const [answer] = await qaResults(
        repo.git,
        { base, head: candidate },
        config,
        plan.record.binding.request,
        [plan],
      );
      return answer?.validity.status;
    };
    assert.deepEqual(
      [
        await qaBaseMoved(repo.git, { base, head }, bound, config),
        await status(head),
        await status(feature(base)),
      ],
      expected,
      [path, from, to].join(' '),
    );
  }
});
