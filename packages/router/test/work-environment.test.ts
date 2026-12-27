import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RouterRefusal } from '../src/refusal.ts';
import { withoutCurrentDirectoryExecutables } from '../src/work/environment.ts';
import { workGitEnvironment } from '../src/work/tree.ts';
import { runWorkTurn, type WorkRequest } from '../src/work/turn.ts';
import { personalHost } from './support/personal-host.ts';

const guard = 'NoDefaultCurrentDirectoryInExePath';

test('work Git environment removes inherited Git overrides and locks Windows lookup', () => {
  const inherited = {
    PATH: 'trusted tools',
    GIT_CONFIG_COUNT: '1',
    NoDefaultCurrentDirectoryInExePath: '0',
    NODEFAULTCURRENTDIRECTORYINEXEPATH: '0',
  };
  const env = workGitEnvironment(inherited);
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.PATH, inherited.PATH);
  if (process.platform === 'win32') {
    assert.equal(env[guard], '1');
    assert.deepEqual(
      Object.keys(env).filter((key) => key.toLowerCase() === guard.toLowerCase()),
      [guard],
    );
  } else {
    assert.equal(env[guard], '0');
  }
  assert.equal(inherited[guard], '0');
});

test('work client environment locks Windows lookup after client-specific values', () => {
  const inherited = { PATH: 'trusted tools', NODEFAULTCURRENTDIRECTORYINEXEPATH: '0' };
  const env = withoutCurrentDirectoryExecutables(inherited);
  assert.equal(env.PATH, inherited.PATH);
  if (process.platform === 'win32') {
    assert.equal(env[guard], '1');
    assert.deepEqual(
      Object.keys(env).filter((key) => key.toLowerCase() === guard.toLowerCase()),
      [guard],
    );
  } else {
    assert.deepEqual(env, inherited);
  }
});

test('runWorkTurn refuses a state directory nested two levels inside the worktree', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-work-contains-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, 'tree');
  const nestedState = join(tree, 'job', 'state');
  const outsideState = join(root, 'state');
  const common = join(root, 'common');
  for (const folder of [nestedState, outsideState, common])
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  const request = (state: string): WorkRequest => ({
    repository: root,
    common,
    worktree: tree,
    base: 'a'.repeat(40),
    git: process.execPath,
    environment: {},
    deadline: Date.now() + 30_000,
    state,
    job: 'job-1',
    delivery: 'D1',
    model: 'example-model',
    effort: 'high',
    brief: 'check containment',
    conversation: null,
    personalHost: personalHost(['openai']),
    maxConcurrentTurns: 1,
    adapter: {
      client: ['codex'],
      provider: 'openai',
      execution: {
        read: true,
        write: true,
        workLocation: { kind: 'native', path: null },
        providerSession: 'custom',
        confirmedEnd: true,
      },
      async run() {
        throw new Error('adapter must not start');
      },
    },
    security: {
      providerData: [
        { provider: 'openai', operations: ['work'], sides: ['candidate'], attachments: false },
      ],
      secretPatterns: [],
      exclude: [],
      readProfile: { denyPaths: [], allowedTools: ['read', 'list', 'search'] },
    },
  });
  await assert.rejects(
    runWorkTurn(request(nestedState)),
    (error: unknown) => error instanceof RouterRefusal && error.code === 'worktree_invalid',
  );
  // Valid outside state passes containment and reaches openWorkJob (`invalid_request` on non-UUID job).
  await assert.rejects(
    runWorkTurn(request(outsideState)),
    (error: unknown) => error instanceof RouterRefusal && error.code === 'invalid_request',
  );
});
