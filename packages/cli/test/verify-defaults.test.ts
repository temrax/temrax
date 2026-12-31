import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { PROJECT, verifyWorld } from './support/verify.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

async function from(folder: string, action: () => Promise<void>) {
  const before = process.cwd();
  try {
    process.chdir(folder);
    await action();
  } finally {
    process.chdir(before);
  }
}

const originHead = 'refs/remotes/origin/HEAD';
const target = 'refs/remotes/origin/release/next';

test('bare plan and run use the recorded default of the enclosing checkout, read afresh', async (t) => {
  const w = verifyWorld(t);
  git(w.repository, ['update-ref', 'refs/remotes/origin/main', w.candidate]);
  git(w.repository, ['symbolic-ref', originHead, target]);
  await from(join(w.repository, 'test'), async () => {
    const explicit = ['--repository', w.repository, '--base', w.base];
    assert.equal(await run(['verify', 'plan', ...explicit], w.host), EXIT.passed, w.lines.at(-1));
    const planned = w.line();
    assert.equal(planned.plan.base, w.base);
    assert.equal(planned.plan.head, w.candidate);

    git(w.repository, ['update-ref', target, w.base]);
    assert.equal(await run(['verify', 'plan'], w.host), EXIT.passed, w.lines.at(-1));
    assert.deepEqual(w.line().plan, planned.plan);
    assert.equal(w.line().scaffold, planned.scaffold);
    assert.equal(await run(['verify', 'run'], w.host), EXIT.passed, w.lines.at(-1));
    assert.equal(w.line().outcome, 'passed');
    assert.equal(w.line().counts.cases, 2);

    git(w.repository, ['update-ref', '-d', target]);
    assert.equal(await run(['verify', 'plan'], w.host), EXIT.refused);
    assert.equal(w.line().refusal, 'base_unresolved');
    assert.match(w.line().message, /origin\/HEAD.*--repository.*--base/u);
  });
});

test('a bare command never guesses a checkout or a base from HEAD or origin/main', async (t) => {
  const w = verifyWorld(t);
  const host = { ...w.host, execution: () => assert.fail('unexpected execution') };
  await from(w.root, async () => {
    assert.equal(await run(['verify', 'plan'], host), EXIT.refused);
    assert.equal(w.line().refusal, 'checkout_refused');
    assert.match(w.line().message, /--repository.*--base/u);
  });
  git(w.repository, ['update-ref', 'refs/remotes/origin/main', w.base]);
  await from(w.repository, async () => {
    assert.equal(await run(['verify', 'run'], host), EXIT.refused);
    assert.equal(w.line().refusal, 'base_unresolved');
    assert.match(w.line().message, /origin\/HEAD.*--repository.*--base/u);
    assert.equal(existsSync(w.state), false);
  });
});

test('a bare plan checks local Git settings before it looks for the base', async (t) => {
  const w = verifyWorld(t);
  git(w.repository, ['config', 'core.pager', 'example-pager']);
  await from(w.repository, async () => {
    assert.equal(await run(['verify', 'plan'], w.host), EXIT.refused);
    assert.equal(w.line().refusal, 'unsafe_git_configuration');
    assert.match(w.line().message, /core\.pager/u);
    assert.equal(existsSync(w.state), false);
  });
});

test('bare run still requires the approval of the team at the base', async (t) => {
  const w = verifyWorld(
    t,
    { schemaVersion: 5, ...teamProject },
    {
      ...PROJECT,
      'temrax.config.json': JSON.stringify({ schemaVersion: 5 }),
    },
  );
  git(w.repository, ['update-ref', target, w.base]);
  git(w.repository, ['symbolic-ref', originHead, target]);
  await from(w.repository, async () => {
    const host = { ...w.host, execution: () => assert.fail('unexpected execution') };
    assert.equal(await run(['verify', 'run'], host), EXIT.refused);
    assert.equal(w.line().refusal, 'missing_option');
    assert.match(w.line().message, /--approval/u);
    assert.equal(existsSync(w.state), false);
  });
});

test('bare verification follows valid Git names and refuses a missing remote target with a local namesake', async (t) => {
  const w = verifyWorld(t);
  await from(w.repository, async () => {
    for (const [name, operation] of [
      ['release+next', 'plan'],
      ['frühling', 'run'],
    ] as const) {
      const ref = 'refs/remotes/origin/' + name;
      git(w.repository, ['update-ref', ref, w.base]);
      git(w.repository, ['symbolic-ref', originHead, ref]);
      assert.equal(await run(['verify', operation], w.host), EXIT.passed, w.lines.at(-1));
      assert.equal(w.line().plan.base, w.base);
      git(w.repository, ['update-ref', '-d', ref]);
      git(w.repository, ['update-ref', 'refs/heads/' + ref, w.base]);
      assert.equal(await run(['verify', operation], w.host), EXIT.refused);
      assert.equal(w.line().refusal, 'base_unresolved');
    }
  });
});
