// Independent decision table for the required PR workflow. No product path lists or
// classifier helpers supply expected results.
import assert from 'node:assert/strict';
import child, { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { scopeOf } from '../queue-gate/pr.ts';

const root = resolve(import.meta.dirname, '../..');
const workflow = JSON.parse(
  readFileSync(join(root, '.github/workflows/queue-gate.yml'), 'utf8')
    .split('\n')
    .slice(1)
    .join('\n'),
);
const source = '1'.repeat(40),
  base = '2'.repeat(40),
  head = '3'.repeat(40),
  merge = '4'.repeat(40),
  blob = '5'.repeat(40);
const env = {
  GITHUB_EVENT_NAME: 'pull_request',
  GITHUB_REPOSITORY: 'org/project',
  GITHUB_WORKFLOW_REF: 'org/project/.github/workflows/queue-gate.yml@refs/heads/main',
  GITHUB_WORKFLOW_SHA: source,
  GITHUB_SHA: merge,
};
const event = (b = base, h = head, ref = 'main') =>
  JSON.stringify({ pull_request: { draft: true, base: { ref, sha: b }, head: { sha: h } } });
const rule = 'temrax.config.json',
  product = 'packages/cli/src/example.ts',
  tool = 'scripts/queue-gate/v5/enforcing.ts';
const config = JSON.stringify({
  schemaVersion: 5,
  review: { required: [{ role: 'review', paths: ['packages/cli/src/'] }] },
});
const mixed = (rules: string[], file = product) => ({
  exit: 1,
  reason: 'mixed_change',
  rules,
  product: [file],
});
const allowed = (kind: string) => ({ exit: 0, kind });

test('a candidate cannot change the protected list or start work in the guard', async (t) => {
  const unexpected = () => assert.fail('the in-process scope guard started work');
  for (const method of [
    'spawn',
    'spawnSync',
    'execFile',
    'execFileSync',
    'exec',
    'execSync',
    'fork',
  ] as const)
    t.mock.method(child, method, unexpected);
  t.mock.method(globalThis, 'fetch', unexpected);
  t.mock.method(Socket.prototype, 'connect', unexpected);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const reads: Record<string, string | Buffer> = {
    'rev-parse': source,
    'rev-list': [merge, base, head].join(' '),
    'ls-tree': '100644 blob ' + blob + '\t' + rule + '\0',
    'cat-file': config,
    diff: '',
    'merge-base': '',
  };
  const git = (...args: string[]) => {
    const [action, ...rest] = args;
    if (action === 'ls-tree') assert.deepEqual(rest, ['-z', base, '--', rule]);
    if (action === 'cat-file') assert.deepEqual(rest, ['blob', blob]);
    if (action === 'diff') assert.deepEqual(rest.slice(-3), [base, merge, '--']);
    if (action === 'merge-base') {
      assert.equal(rest[0], '--is-ancestor');
      assert.equal(rest[2], 'refs/remotes/origin/main');
    }
    assert.ok(action && Object.hasOwn(reads, action));
    return Buffer.from(reads[action]!);
  };
  const upper = 'Packages/cli/src/verify.ts';
  const pin = 'temrax.pin.json',
    gate = 'scripts/ci/gate.ts';
  for (const [paths, expected] of [
    [[], allowed('none')],
    [[rule, 'docs/x.md'], allowed('rule')],
    [[rule, 'docs/x.md', product], mixed([rule])],
    [[pin, 'docs/x.md'], allowed('rule')],
    [[pin, 'docs/x.md', product], mixed([pin])],
    [[gate], allowed('rule')],
    [[gate, product], mixed([gate])],
    [[product], allowed('product')],
    [[tool], allowed('rule')],
    [[tool, product], mixed([tool])],
    [[tool, rule, product], mixed([tool, rule])],
    [[tool, rule], allowed('rule')],
    [[rule, upper], mixed([rule], upper)],
  ] as const) {
    reads.diff = paths.map((p) => p + '\0').join('');
    assert.deepEqual(await scopeOf(env, event(), git), expected);
  }
  reads.diff = rule + '\0';
  for (const patch of [
    { GITHUB_EVENT_NAME: 'merge_group' },
    { GITHUB_WORKFLOW_REF: 'other' },
    { GITHUB_WORKFLOW_SHA: head },
  ])
    await assert.rejects(scopeOf({ ...env, ...patch }, event(), git));
  for (const text of ['{', event('short'), event(base, 'short'), event(base, head, 'wrong')])
    await assert.rejects(scopeOf(env, text, git));
  for (const cmd of ['merge-base', 'rev-list', 'diff']) {
    await assert.rejects(
      scopeOf(env, event(), (...args) => {
        if (args[0] === cmd) throw new Error('read failed');
        return git(...args);
      }),
    );
  }
  for (const offMain of [source, base])
    await assert.rejects(
      scopeOf(env, event(), (...args) => {
        if (args[0] === 'merge-base' && args[2] === offMain) throw new Error('not on main');
        return git(...args);
      }),
    );
  for (const [key, bad] of [
    ['ls-tree', ['']],
    [
      'rev-list',
      [[base], [base, head, source], [head, base], ['short', head]].map((ps) =>
        [merge, ...ps].join(' '),
      ),
    ],
    [
      'cat-file',
      [
        '{"schemaVersion":5,"schemaVersion":5}',
        '{"schemaVersion":999}',
        '{"schemaVersion":5,"review":{"required":false}}',
      ],
    ],
    ['diff', [Buffer.from([255, 0]), 'truncated', '\0']],
  ] as const) {
    const saved = reads[key]!;
    for (const value of bad) {
      reads[key] = value;
      await assert.rejects(scopeOf(env, event(), git));
    }
    reads[key] = saved;
  }
  assert.deepEqual(await scopeOf(env, event(), git), allowed('rule'));

  // The workflow, reported base and actual parent can be three different commits.
  const actual = '6'.repeat(40);
  const drift = (parents: string[], failAt = -1) => {
    let calls = 0;
    const result = scopeOf(env, event(), (...args) => {
      if (++calls === failAt) throw new Error('missing proof');
      if (args[0] === 'rev-list') return Buffer.from([merge, ...parents].join(' '));
      if (args[0] === 'merge-base' && args[2] === base) {
        assert.deepEqual(args.slice(1), ['--is-ancestor', base, actual]);
        return Buffer.alloc(0);
      }
      if (args[0] === 'ls-tree') {
        assert.equal(args[2], actual);
        return Buffer.from(reads['ls-tree']!);
      }
      if (args[0] === 'diff') {
        assert.deepEqual(args.slice(-3), [actual, merge, '--']);
        return Buffer.from(reads.diff!);
      }
      return git(...args);
    });
    return { result, calls: () => calls };
  };
  const pair = [actual, head];
  const anchor = drift(pair);
  assert.deepEqual(await anchor.result, allowed('rule'));
  for (let i = 1; i <= anchor.calls(); i++) await assert.rejects(drift(pair, i).result);
  await assert.rejects(drift([actual, base]).result);
  await assert.rejects(drift([...pair, base]).result);
  assert.deepEqual(await drift(pair).result, allowed('rule'));
});

test('the actual guard starts without installed packages and sees both names and only the proposed changes', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function file(path: string) {
    const dst = join(cwd, path);
    mkdirSync(dirname(dst), { recursive: true });
    return dst;
  }
  // Copy just the reader and its imported documents, without installed packages.
  const documents = (reader: string) =>
    Array.from(
      readFileSync(join(root, reader), 'utf8').matchAll(/from '\.\.\/([\w-]+\.schema\.json)'/gu),
      (match) => 'packages/schema/' + match[1],
    );
  for (const path of [
    'package.json',
    'scripts/queue-gate/pr.ts',
    tool,
    'scripts/queue-gate/v5/tree.ts',
    'scripts/queue-gate/v5/json.ts',
    'packages/verify/src/guard.ts',
    'packages/core/src/config.ts',
    'packages/core/src/config-source.ts',
    'packages/schema/src/config.ts',
    'packages/schema/src/config-types.ts',
    'packages/schema/src/config-secrets.ts',
    'packages/schema/src/json-text.ts',
    'packages/schema/src/decimal.ts',
    'packages/schema/src/schema.ts',
    ...documents('packages/schema/src/config.ts'),
    ...documents('packages/schema/src/schema.ts'),
  ])
    copyFileSync(join(root, path), file(path));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        ...args,
      ],
      { cwd, encoding: 'utf8' },
    ).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(file(rule), config);
  writeFileSync(file(product), 'product');
  writeFileSync(file('docs/a.md'), 'a');
  git('add', '.');
  const original = git('write-tree');
  const commit = (tree: string, ...parents: string[]) =>
    git('commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', 'fixture');
  const start = commit(original);
  git('update-ref', 'HEAD', start);
  git('update-ref', 'refs/remotes/origin/main', start);
  const [node, command] = workflow.jobs.scope.steps.at(-1).run.split(' ');
  assert.equal(node, 'node');
  assert.equal(command, 'scripts/queue-gate/pr.ts');
  const eventFile = file('event.json');
  function check(
    b: string,
    h: string,
    tree: string,
    expected: ReturnType<typeof mixed> | ReturnType<typeof allowed> | null,
    reported = b,
    workflowSource = start,
    proposed = commit(tree, b, h),
  ) {
    writeFileSync(eventFile, event(reported, h));
    const answer = spawnSync(process.execPath, [command], {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        ...env,
        GITHUB_WORKFLOW_SHA: workflowSource,
        GITHUB_SHA: proposed,
        GITHUB_EVENT_PATH: eventFile,
      },
    });
    assert.equal(answer.status, expected?.exit ?? 1, answer.stderr);
    if (expected) assert.deepEqual(JSON.parse(answer.stdout), expected);
    else assert.equal(answer.stdout, '');
  }
  const empty = commit(original, start);
  check(start, empty, original, allowed('none'));
  // Put the self-qualifying edits in Git only. The checkout must still contain the guard.
  function replace(path: string, content: string) {
    writeFileSync(file('proposed'), content);
    const id = git('hash-object', '-w', 'proposed');
    git('update-index', '--cacheinfo', '100644,' + id + ',' + path);
  }
  replace(rule, '{}');
  replace(tool, '');
  const rules = git('write-tree'),
    r = commit(rules, start);
  check(start, r, rules, allowed('rule'));
  check(start, r, rules, null, start, start, r);
  git('mv', product, 'docs/example.ts');
  const renamed = git('write-tree');
  const successor = commit(renamed, r);
  check(start, successor, renamed, mixed([tool, rule]));
  check(start, commit(renamed, successor), renamed, mixed([tool, rule]));
  git('read-tree', rules);
  const added = 'packages/cli/src/new.ts';
  git('mv', 'docs/a.md', added);
  const incoming = git('write-tree');
  check(start, commit(incoming, r), incoming, mixed([tool, rule], added));
  git('read-tree', rules);
  writeFileSync(file('docs/a.md'), 'a');
  git('mv', 'docs/a.md', 'docs/b.md');
  const docs = git('write-tree');
  check(start, commit(docs, r), docs, allowed('rule'));
  git('read-tree', original);
  writeFileSync(file(product), 'edit');
  git('add', product);
  const edited = git('write-tree'),
    branch = commit(edited, start);
  check(start, branch, edited, allowed('product'));
  check(start, commit(edited, branch), edited, allowed('product'));
  writeFileSync(file('AGENTS.md'), 'new rule');
  git('add', 'AGENTS.md');
  const combined = git('write-tree');
  git('read-tree', original);
  git('add', 'AGENTS.md');
  const moved = commit(git('write-tree'), start);
  git('update-ref', 'refs/remotes/origin/main', moved);
  check(moved, branch, combined, allowed('product'));
  check(moved, commit(combined, moved), combined, allowed('product'));
  git('read-tree', renamed);
  git('add', 'AGENTS.md');
  const rebased = git('write-tree');
  check(moved, commit(rebased, moved), rebased, mixed([tool, rule]));
  // A stale report alone must neither attribute the main rule to H nor exempt H's own rules.
  check(moved, branch, combined, allowed('product'), start, start);
  git('update-ref', 'HEAD', moved);
  check(moved, branch, combined, allowed('product'), start, moved);
  check(moved, successor, rebased, mixed([tool, rule]), start, moved);

  // The side commit is not on main yet. Neither direction of the mismatch is safe.
  const side = commit(original, start);
  check(side, branch, edited, null, start, moved);
  check(moved, branch, combined, null, side, moved);
  const joined = commit(git('rev-parse', moved + '^{tree}'), moved, side);
  git('update-ref', 'HEAD', joined);
  git('update-ref', 'refs/remotes/origin/main', joined);
  const proposed = commit(combined, joined, branch);
  check(joined, branch, combined, allowed('product'), side, joined, proposed);
  check(joined, branch, combined, allowed('product'), start, joined, proposed);
  // Even a reported base on main cannot be ahead of the first parent.
  check(moved, branch, combined, null, joined, joined);
  check(moved, branch, combined, allowed('product'), start, joined);

  // Only the new first parent protects docs. The head edits a tool and that document.
  git('read-tree', original);
  replace(tool, '');
  replace('docs/a.md', 'edit');
  const docHead = commit(git('write-tree'), start);
  git('read-tree', joined);
  replace(rule, config.replace('packages/cli/src/', 'docs/a.md'));
  const stricter = commit(git('write-tree'), joined);
  git('update-ref', 'HEAD', stricter);
  git('update-ref', 'refs/remotes/origin/main', stricter);
  replace(tool, '');
  replace('docs/a.md', 'edit');
  check(stricter, docHead, git('write-tree'), mixed([tool], 'docs/a.md'), start, stricter);
  git('update-ref', 'HEAD', start);
  // The trusted program must actually call the product classifier.
  writeFileSync(
    file('packages/verify/src/guard.ts'),
    "export const classifyChange = () => ({ kind: 'mixed', rule: ['forced'], product: ['test'] });",
  );
  check(start, r, rules, mixed(['forced'], 'test'));
});
