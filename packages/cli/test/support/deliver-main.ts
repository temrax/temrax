import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { TestContext } from 'node:test';
import { project } from '../../src/deliver.ts';
import { deliverProject } from './deliver-command.ts';
import { setup } from './delivery.ts';
import { git } from './gate-world.ts';
import { launcher } from './verify-listing.ts';
import { gitPath } from './world.ts';
import { branchRules } from '../../../vcs-github/test/support/world.ts';

export const manifest = {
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
export const packages = { 'node_modules/vitest': vitest };
export const lock = (entries: object) => JSON.stringify({ lockfileVersion: 3, packages: entries });
const combined = `import { readFileSync } from 'node:fs';
if (!readFileSync('src/a.ts','utf8').includes('a = 2') || readFileSync('docs/guide.md','utf8').trim() !== 'updated') throw Error('wrong tree');`;

export async function example(
  t: TestContext,
  change: Record<string, string> = { 'docs/guide.md': 'updated\n' },
  queue = false,
  testPath = 'src/view.test.mjs',
  extra?: 'lint' | 'playwright' | 'node' | 'neutral-docs',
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
  /** Sees each question to GitHub and each Git command of the delivery right before it runs. */
  const watch: { seen(step: string): void } = { seen: () => undefined };
  const host: typeof baseHost = {
    ...baseHost,
    execution: (slot) => {
      const execute = baseHost.execution(slot);
      if (extra !== 'neutral-docs' || basename(slot) !== 'adapter') return execute;
      return async (request) => {
        const result = await execute(request);
        const { operation, input } = JSON.parse(request.input);
        if (
          operation !== 'affected' ||
          input.changed.length !== 1 ||
          input.changed[0] !== 'docs/guide.md'
        )
          return result;
        const reply = JSON.parse(result.stdout);
        assert.equal(reply.outcome, 'answered');
        return {
          ...result,
          stdout: JSON.stringify({ ...reply, output: { tests: [], groups: [], unknown: [] } }),
        };
      };
    },
    github: () => ({
      run: async (args, input, limit) => {
        watch.seen('github');
        if (!args.some((arg) => arg.includes('viewerPermission')))
          return github.run(args, input, limit);
        const repository = {
          viewerPermission: 'WRITE',
          mergeQueue: queue ? { id: 'MQ_kwDOExample0001' } : null,
          squashMergeAllowed: true,
          mergeCommitAllowed: true,
          rebaseMergeAllowed: true,
          defaultBranchRef: {
            name: 'main',
            target: { oid: fixture.remote.tip ?? row.base },
            ...branchRules(),
          },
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
      watch.seen(args[0]!);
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
  return { ...fixture, run, tip, current, pushes, ref, watch };
}
