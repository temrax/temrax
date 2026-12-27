import assert from 'node:assert/strict';
import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseStackRequest } from '@temrax/schema/stack-protocol';
import { repositoryHead } from '@temrax/verify';
import { lockfileOf } from '../../stack-node/test/support/lockfile.ts';
import { toyRepository } from '../../verify/test/support/world.ts';
import type { Host } from '../src/host.ts';
import {
  knownEnvironment,
  planCandidate,
  verifyPlaces,
  type PlanInput,
} from '../src/verify-plan.ts';
import { makeHost } from './support/world.ts';

const nodeFiles = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs': 'import test from "node:test"; test("one",()=>{});',
};
const ordinary = ['describe', 'affected', 'steps'];

function project(
  t: TestContext,
  files: Record<string, string>,
  stack: object = { adapter: 'node' },
  change: Record<string, string> = { 'src/app.js': 'export const n = 2;' },
) {
  const { host, root } = makeHost(t, null);
  const candidate = toyRepository(t, {
    'temrax.config.json': JSON.stringify({
      schemaVersion: 9,
      operation: { mode: 'single-user' },
      evidence: { stack },
    }),
    'src/app.js': 'export const n = 1;',
    ...files,
  });
  const base = candidate.run('rev-parse', 'HEAD');
  candidate.commit(change);
  const calls: string[] = [];
  const places = verifyPlaces(join(host.home, '.temrax', 'state'));
  mkdirSync(places.jobRoot, { recursive: true });
  const plan = (edit?: () => void, queueRepository?: string) => {
    calls.length = 0;
    const execution: Host['execution'] = (slot) => {
      const execute = host.execution(slot);
      return async (request) => {
        const { operation } = parseStackRequest(request.input);
        calls.push(operation);
        const answer = await execute(request);
        assert.equal(answer.started && answer.confirmedEnd && answer.code === 0, true, operation);
        if (operation === 'steps' && edit) {
          edit();
          edit = undefined;
        }
        return answer;
      };
    };
    const input: PlanInput = {
      candidate,
      base,
      contract: repositoryHead(),
      ...(queueRepository ? { queueRepository } : {}),
      host: { ...host, execution },
      profile: { environment: knownEnvironment(host), tools: new Map() },
      profileDigest: 'a'.repeat(64),
      places: { ...places, jobs: places.jobRoot, reports: join(root, 'reports') },
    };
    return planCandidate(input);
  };
  return { candidate, calls, plan };
}

test('losing a required TypeScript configuration after steps invalidates describe', async (t) => {
  const { candidate, calls, plan } = project(
    t,
    {
      ...nodeFiles,
      'tsconfig.json': '{}',
      'pnpm-lock.yaml': lockfileOf({
        'node_modules/typescript/package.json': '{"version":"5.9.3"}',
      }),
    },
    { adapter: 'node', checks: ['typecheck'] },
  );
  const stable = await plan();
  assert.ok(stable.basePlan.steps.some((s) => s.fixed));
  assert.deepEqual(calls, ordinary);
  const file = join(candidate.repository, 'tsconfig.json');
  await assert.rejects(
    plan(() => renameSync(file, file + '.old')),
    { stop: 'adapter_refused' },
  );
  assert.deepEqual(calls, [...ordinary, 'describe']);
});

test('Python asks again for the whole suite and refuses a newly added member', async (t) => {
  const { candidate, calls, plan } = project(
    t,
    { 'test/test_a.py': 'def test_a(): pass\n' },
    { adapter: 'python' },
    { 'src/app.py': 'n = 2\n' },
  );
  const stable = await plan();
  assert.deepEqual(
    stable.selection.groups.map((g) => g.members),
    [['test/test_a.py']],
  );
  assert.deepEqual(calls, [...ordinary, 'steps', 'describe']);
  await assert.rejects(
    plan(() => candidate.write({ 'test/test_b.py': 'def test_b(): pass\n' })),
    { stop: 'adapter_refused' },
  );
  assert.deepEqual(calls, [...ordinary, 'steps']);
});

test('a mixed Node and Vitest suite gets fresh step facts for both groups', async (t) => {
  const { candidate, calls, plan } = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'node --test "test/*.mjs"' },
      devDependencies: { vitest: '4.1.10' },
    }),
    'test/a.mjs': nodeFiles['test/a.test.mjs'],
    'test/b.spec.ts': 'import {test} from "vitest"; test("two",()=>{});',
  });
  candidate.write({
    'node_modules/vitest/package.json': JSON.stringify({
      name: 'vitest',
      version: '4.1.10',
      bin: { vitest: './vitest.mjs' },
    }),
    'node_modules/vitest/vitest.mjs': '',
  });
  const planned = await plan();
  assert.deepEqual(planned.selection.groups, [
    { group: 'node', members: ['test/a.mjs'] },
    { group: 'vitest', members: ['test/b.spec.ts'] },
  ]);
  assert.deepEqual(calls, [...ordinary, 'steps', 'describe']);
});

test('a returned adapter starts independent jobs for the exact same questions', async (t) => {
  const { calls, plan } = project(t, nodeFiles);
  const { adapter, selection } = await plan();
  assert.deepEqual(calls.splice(0), ordinary);
  assert.equal((await adapter.describe()).outcome, 'answered');
  assert.equal((await adapter.steps(selection.groups)).outcome, 'answered');
  assert.deepEqual(calls, ['describe', 'steps']);
});

test('release plans retain all five supervised calls while selecting the release test alone', async (t) => {
  const check = 'scripts/test/release-version.test.ts';
  function versions(version: string) {
    const files: Record<string, string> = {
      'pnpm-lock.yaml': '        specifier: workspace:' + version + '\n',
    };
    for (const folder of ['cli', ...Array.from({ length: 24 }, (_, i) => 'part-' + i)]) {
      const manifest =
        folder === 'cli'
          ? { name: 'temrax', version, dependencies: { '@temrax/part-0': 'workspace:' + version } }
          : { name: '@temrax/' + folder, version };
      files['packages/' + folder + '/package.json'] = JSON.stringify(manifest, null, 2) + '\n';
    }
    return files;
  }
  const { calls, plan } = project(
    t,
    {
      ...nodeFiles,
      'package.json': JSON.stringify({
        scripts: { test: 'node --test "test/*.test.mjs" "scripts/test/*.test.ts"' },
      }),
      [check]: nodeFiles['test/a.test.mjs'],
      'CHANGELOG.md': '## 3.0.0\n',
      ...versions('3.0.0'),
    },
    { adapter: 'node' },
    { 'CHANGELOG.md': '## 3.0.1\n\nFix.\n\n## 3.0.0\n', ...versions('3.0.1') },
  );
  const queue = await plan(undefined, 'temrax/temrax');
  assert.deepEqual(
    queue.basePlan.steps.flatMap((step) => step.members),
    [check],
  );
  assert.deepEqual(calls, [...ordinary, 'steps', 'describe']);
  const other = await plan(undefined, 'other/project');
  assert.deepEqual(
    other.basePlan.steps.flatMap((step) => step.members),
    [check, 'test/a.test.mjs'],
  );
});
