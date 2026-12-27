import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { launcher } from './support/verify-listing.ts';
import { gitPath } from './support/world.ts';
import { branchRules } from '../../vcs-github/test/support/world.ts';

const manifest = {
  private: true,
  scripts: { test: 'vitest run' },
  devDependencies: { vitest: '5.1.2' },
};
const vitest = {
  version: '5.1.2',
  bin: { vitest: './vitest.mjs' },
  resolved: 'https://registry.npmjs.org/vitest/-/vitest-5.1.2.tgz',
  integrity: 'sha512-' + Buffer.alloc(64, 7).toString('base64'),
};
const packages = { 'node_modules/vitest': vitest };
const lock = (entries: object) => JSON.stringify({ lockfileVersion: 3, packages: entries });
const combined = `import { readFileSync } from 'node:fs';
if (!readFileSync('src/a.ts','utf8').includes('a = 2') || readFileSync('docs/guide.md','utf8').trim() !== 'updated') throw Error('wrong tree');`;

async function example(
  t: TestContext,
  change: Record<string, string> = { 'docs/guide.md': 'updated\n' },
  queue = false,
  testPath = 'src/view.test.mjs',
  extra?: 'lint' | 'playwright' | 'node',
) {
  const extraFiles: Record<string, string> = {};
  const dependencies: Record<string, string> = { ...manifest.devDependencies };
  const entries: Record<string, object> = { ...packages };
  if (extra === 'lint' || extra === 'playwright') {
    const lint = extra === 'lint';
    const name = lint ? 'eslint' : '@playwright/test';
    const version = lint ? '9.10.0' : '1.61.1';
    dependencies[name] = version;
    entries['node_modules/' + name] = {
      version,
      bin: lint ? { eslint: 'bin/eslint.js' } : { playwright: 'cli.js' },
      resolved:
        'https://registry.npmjs.org/' +
        name +
        '/-/' +
        (lint ? 'eslint' : 'test') +
        '-' +
        version +
        '.tgz',
      integrity: 'sha512-' + Buffer.alloc(64, 8).toString('base64'),
    };
  }
  if (extra === 'playwright') {
    extraFiles['playwright.config.ts'] = "export default {testDir:'./browser'};\n";
    extraFiles['browser/view.spec.ts'] = 'export {};\n';
  }
  if (extra === 'node') extraFiles['test/native.mjs'] = 'export {};\n';
  const projectManifest = {
    ...manifest,
    scripts: extra === 'node' ? { test: 'node --test test/native.mjs' } : manifest.scripts,
    devDependencies: dependencies,
  };
  const fixture = await setup(t, 'pass', queue, {
    configText: JSON.stringify({
      schemaVersion: 7,
      operation: { mode: 'single-user' },
      evidence: {
        verify: { effectLevel: 'required' },
        ...(extra === 'lint' ? { stack: { adapter: 'node', checks: ['lint'] } } : {}),
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
    files: {
      '.gitignore': '.temrax/\nnode_modules/\n',
      'ui/screen.ts': 'export const screen = 2;\n',
      ...extraFiles,
      'package.json': JSON.stringify(projectManifest),
      'package-lock.json': lock({ '': projectManifest, ...entries }),
      [testPath]: combined,
      'docs/guide.md': 'original\n',
      'docs/AGENTS.md': 'project rules\n',
    },
  });
  const { world, row, hostFor } = fixture;
  const { work, bare, head, base } = world;
  const ref = 'refs/heads/' + row.branch;
  const tip = world.commitOn(base, change, 'Another delivery');
  row.base = tip;
  git(work, ['update-ref', 'refs/remotes/origin/main', base]);
  git(work, ['checkout', '--quiet', row.branch]);
  git(work, ['push', '--quiet', bare, head + ':' + ref]);
  const modules = join(work, 'node_modules');
  mkdirSync(join(modules, 'vitest'), { recursive: true });
  writeFileSync(join(modules, '.package-lock.json'), lock(entries));
  writeFileSync(
    join(modules, 'vitest/package.json'),
    JSON.stringify({ name: 'vitest', ...vitest }),
  );
  writeFileSync(join(modules, 'vitest/vitest.mjs'), launcher);
  const baseHost = hostFor([row]);
  const github = baseHost.github!(gitPath());
  const host: typeof baseHost = {
    ...baseHost,
    github: () => ({
      run: async (args, input, limit) => {
        if (!args.some((arg) => arg.includes('viewerPermission')))
          return github.run(args, input, limit);
        const repository = {
          viewerPermission: 'WRITE',
          mergeQueue: queue ? { id: 'MQ_kwDOExample0001' } : null,
          squashMergeAllowed: true,
          mergeCommitAllowed: true,
          rebaseMergeAllowed: true,
          defaultBranchRef: { name: 'main', target: { oid: row.base }, ...branchRules() },
        };
        return { exit: 0, stdout: Buffer.from(JSON.stringify({ data: { repository } })) };
      },
    }),
  };
  const pushes: string[] = [];
  const current = () => git(work, ['rev-parse', 'HEAD']);
  const run = async (push: 'allow' | 'refuse' | 'unconfirmed' = 'allow') =>
    deliverProject(host, await project(host, work, gitPath()), (repo, args) => {
      assert.equal(repo.repository, work);
      if (args[0] === 'push') {
        const commit = current();
        pushes.push(commit);
        assert.equal(args.at(-1), commit + ':' + ref);
        if (push === 'refuse') return null;
        const result = git(
          work,
          args.map((part) => (part === 'origin' ? bare : part)),
        );
        if (push === 'allow') row.head = world.tip(ref)!;
        return result;
      }
      try {
        return git(work, args);
      } catch (error) {
        if (args[0] === 'config') return null;
        throw error;
      }
    });
  return { ...fixture, run, tip, current, pushes, ref };
}

test('the installed Vitest project verifies the combined files and lands the pushed merge', async (t) => {
  const { world, tip, current, pushes, run, ref, service } = await example(t);
  const exit = await run();
  assert.equal(exit, EXIT.passed, JSON.stringify(world.last()));
  assert.equal(world.last().outcome, 'merged');
  assert.equal(git(world.work, ['show', '-s', '--format=%P', 'HEAD']), world.head + ' ' + tip);
  assert.equal(world.tip(ref), current());
  assert.deepEqual(pushes, [current()]);
  assert.deepEqual(
    service.advances().map(({ variables }) => [variables.ref, variables.base, variables.head]),
    [['refs/heads/main', tip, current()]],
  );
  assert.match(world.world.output.stderr, /Merging main once.*temrax verify run/u);
});

test('a conflict preserves the branch, index and files', async (t) => {
  const { world, run, current, pushes, service } = await example(t, { 'src/a.ts': 'other\n' });
  assert.equal(await run(), EXIT.domainBlocked);
  assert.equal(world.last().outcome, 'merge_refused');
  assert.equal(current(), world.head);
  assert.equal(git(world.work, ['status', '--porcelain']), '');
  assert.equal(readFileSync(join(world.work, 'src/a.ts'), 'utf8').trim(), 'export const a = 2;');
  assert.deepEqual(pushes, []);
  assert.deepEqual(service.advances(), []);
});

test('a moved npm lock gives manual steps and leaves the branch alone', async (t) => {
  const { world, run, tip, current, pushes } = await example(t, {
    'package-lock.json': lock({ '': manifest, ...packages }) + '\n',
  });
  await assert.rejects(
    run(),
    (error: Error) =>
      error.message.includes('git merge --no-edit --no-overwrite-ignore ' + tip) &&
      error.message.includes('npm ci'),
  );
  assert.equal(current(), world.head);
  assert.deepEqual(pushes, []);
});

test('a bound Vitest without a test candidate must not change the checkout', async (t) => {
  const { world, run, current, pushes, service } = await example(
    t,
    undefined,
    false,
    'src/view.mjs',
  );
  await assert.rejects(run(), { code: 'base_changed' });
  assert.equal(current(), world.head);
  assert.equal(git(world.work, ['status', '--porcelain']), '');
  assert.deepEqual(pushes, []);
  assert.deepEqual(service.advances(), []);
});

for (const extra of ['lint', 'playwright', 'node'] as const) {
  test('an unbound tool or additional Node suite stops before merge: ' + extra, async (t) => {
    const { world, run, current, pushes, service } = await example(
      t,
      undefined,
      false,
      undefined,
      extra,
    );
    const answer = await run().catch((error: unknown) => error);
    assert.equal(current(), world.head);
    assert.equal(git(world.work, ['status', '--porcelain']), '');
    assert.deepEqual(pushes, []);
    assert.deepEqual(service.advances(), []);
    assert.ok(answer instanceof Error && 'code' in answer && answer.code === 'base_changed');

    if (extra === 'lint') {
      const folder = join(world.work, 'node_modules/eslint');
      mkdirSync(join(folder, 'bin'), { recursive: true });
      writeFileSync(
        join(folder, 'package.json'),
        JSON.stringify({
          name: 'eslint',
          version: '9.10.0',
          bin: { eslint: 'bin/eslint.js' },
        }),
      );
      writeFileSync(
        join(folder, 'bin/eslint.js'),
        "if (!process.argv.includes('--max-warnings')) process.exit(1);",
      );
      assert.equal(await run(), EXIT.passed, JSON.stringify(world.last()));
      assert.deepEqual(pushes, [current()]);
      assert.equal(world.last().outcome, 'merged');
    }
  });
}

test('a queue keeps the original PR head', async (t) => {
  const { world, run, current, pushes } = await example(t, undefined, true);
  await assert.rejects(run(), { code: 'base_changed' });
  assert.equal(current(), world.head);
  assert.deepEqual(pushes, []);
});

test('a different push destination leaves even the local branch alone', async (t) => {
  const { world, run, current, pushes } = await example(t);
  git(world.work, [
    'config',
    'remote.origin.pushurl',
    'https://github.com/example-org/another.git',
  ]);
  await assert.rejects(run(), { code: 'base_changed' });
  assert.equal(current(), world.head);
  assert.deepEqual(pushes, []);
});

test('a rule file in the documentation is not an ordinary edit', async (t) => {
  const { world, run, current, pushes } = await example(t, { 'docs/AGENTS.md': 'new rules\n' });
  await assert.rejects(run(), { code: 'base_changed' });
  assert.equal(current(), world.head);
  assert.deepEqual(pushes, []);
});

test('a failing combined tree stays local', async (t) => {
  const { world, run, current, pushes, service } = await example(t, { 'docs/guide.md': 'wrong\n' });
  assert.equal(await run(), EXIT.domainBlocked);
  assert.notEqual(current(), world.head);
  assert.match(world.last().hint, /push any unpublished work/u);
  assert.deepEqual(pushes, []);
  assert.deepEqual(service.advances(), []);
});

test('a second advance during verification prevents the push and landing', async (t) => {
  const { world, run, current, onRead, row, pushes, service } = await example(t);
  onRead(() => {
    if (current() !== world.head) row.base = 'a'.repeat(40);
  });
  await assert.rejects(run(), { code: 'base_changed' });
  assert.notEqual(current(), world.head);
  assert.deepEqual(pushes, []);
  assert.deepEqual(service.advances(), []);
});

for (const push of ['refuse', 'unconfirmed'] as const)
  test('no landing after a branch push with outcome ' + push, async (t) => {
    const { world, current, ref, run, pushes, service } = await example(t);
    await assert.rejects(run(push), { code: push === 'refuse' ? 'base_changed' : 'pull_refused' });
    assert.deepEqual(pushes, [current()]);
    assert.equal(world.tip(ref), push === 'refuse' ? world.head : current());
    assert.deepEqual(service.advances(), []);
  });

test('after a confirmed push and a refused landing, a second call needs no branch update', async (t) => {
  const { world, run, remote, current, ref, pushes, service } = await example(t);
  remote.rules = {
    rules: {
      totalCount: 1,
      nodes: [{ type: 'REQUIRED_STATUS_CHECKS', parameters: { requiredStatusChecks: null } }],
    },
  };
  assert.equal(await run(), EXIT.jobBlocked);
  const merged = current();
  assert.equal(world.tip(ref), merged);
  assert.deepEqual(service.advances(), []);
  delete remote.rules;
  assert.equal(await run(), EXIT.passed);
  assert.equal(world.last().outcome, 'merged');
  assert.equal(current(), merged);
  assert.deepEqual(pushes, [merged]);
  assert.equal(service.advances().length, 1);
});
