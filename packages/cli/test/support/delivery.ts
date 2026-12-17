import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { project } from '../../src/deliver.ts';
import type { Host } from '../../src/host.ts';
import { VERIFIED_PROJECT } from './claim-7.ts';
import { gateWorld, git, NAME, PULL } from './gate-world.ts';
import { gitPath } from './world.ts';
import { landingAnswer, ok, platform, pullAnswer } from '../../../vcs-github/test/support/world.ts';

export async function setup(
  t: TestContext,
  mode: 'pass' | 'python' | 'red' | 'observing' | 'moved' = 'pass',
) {
  const world = await gateWorld(t, {
    config: {
      required: [],
      gateEffect: 'required',
      extra: {
        evidence: {
          ...(mode === 'python' ? { stack: { adapter: 'python' } } : {}),
          verify: { effectLevel: mode === 'observing' ? 'observing' : 'required' },
        },
      },
    },
    ...(mode === 'python'
      ? {
          delivery: {
            'tests/test_number.py':
              'import pytest\n\ndef test_rounding():\n    assert 0.3 == pytest.approx(0.1 + 0.2)\n',
          },
        }
      : {}),
    files:
      mode === 'python'
        ? {
            '.gitignore': '.temrax/\n__pycache__/\n.pytest_cache/\n',
            'pyproject.toml': '[project]\nname = "example"\nversion = "0.0.0"\n',
          }
        : {
            ...VERIFIED_PROJECT,
            'test/a.test.mjs':
              "import test from 'node:test';\n" +
              (mode === 'red'
                ? "test('fails',()=>{throw Error('failed')});"
                : "test('passes',()=>{});"),
          },
  });
  const { work, head, base } = world;
  git(work, ['branch', '-m', 'feature/first']);
  git(work, ['remote', 'add', 'origin', 'https://github.com/' + NAME + '.git']);
  const row = {
    number: PULL,
    source: NAME,
    target: NAME,
    branch: 'feature/first',
    state: 'open',
    draft: false,
    head,
    base,
    ref: 'main',
  };
  const service = platform({
    read: () =>
      ok(
        pullAnswer(
          {
            headRefOid: head,
            baseRef: { target: { oid: mode === 'moved' ? 'd'.repeat(40) : base } },
          },
          { mergeQueue: null },
        ),
      ),
    landing: (n) => ok(JSON.stringify(landingAnswer(base, head, n === 2))),
    advance: () => ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } })),
  });
  const hostFor = (rows: unknown): Host => ({
    ...world.host,
    github: () => ({
      run: async (args, input, limit) => {
        if (args[0] === 'api' && args[1] === '--hostname') {
          assert.equal(args[2], 'github.com');
          assert.equal(
            args[3],
            'repos/' + NAME + '/pulls?state=open&per_page=2&head=example-org%3Afeature%2Ffirst',
          );
          return { exit: 0, stdout: Buffer.from(JSON.stringify(rows)) };
        }
        return service.runner.run(args, input, limit);
      },
    }),
  });
  const target = await project(world.host, work, gitPath());
  return { world, service, target, row, hostFor };
}
