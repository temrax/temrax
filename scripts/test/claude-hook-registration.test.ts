import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { allBytes, inboxFiles, world } from '../../packages/observer/test/support/world.ts';

const checkout = resolve(import.meta.dirname, '../..');
const settings = JSON.parse(readFileSync(join(checkout, '.claude/settings.json'), 'utf8'));
const observer = {
  type: 'command',
  command: 'node "$CLAUDE_PROJECT_DIR/packages/cli/src/main.ts" observe hook --client claude-code',
  async: true,
};

test('only six events run the background observer and SessionStart keeps bootstrap first', () => {
  const bootstrap = {
    type: 'command',
    command: 'node "$CLAUDE_PROJECT_DIR/scripts/bootstrap-hooks.ts" --claude-hook',
  };
  assert.deepEqual(settings.hooks, {
    SessionStart: [{ hooks: [bootstrap] }, { hooks: [observer] }],
    SessionEnd: [{ hooks: [{ ...observer, timeout: 1 }] }],
    UserPromptSubmit: [{ hooks: [observer] }],
    Stop: [{ hooks: [observer] }],
    SubagentStart: [{ hooks: [observer] }],
    SubagentStop: [{ hooks: [observer] }],
  });
  assert.equal(settings.env?.TEMRAX_OBS_OBSERVATION_ROOT, undefined);
});

test('the registered SessionStart command silently publishes one marker only with a root', (t) => {
  const command = settings.hooks.SessionStart[1].hooks[0].command;
  assert.equal(command, observer.command);
  const root = world(t, { repository: false });
  const input = JSON.stringify({
    hook_event_name: 'SessionStart',
    session_id: 'example-session-1',
    transcript_path: join(root, 'transcript.jsonl'),
    cwd: root,
    source: 'startup',
  });
  const empty = allBytes(root);
  for (const configuredRoot of [undefined, root]) {
    const result: SpawnSyncReturns<string> = spawnSync('bash', ['-c', command], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        CLAUDE_PROJECT_DIR: checkout,
        TEMRAX_OBS_OBSERVATION_ROOT: configuredRoot,
      },
      input,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if ((result.error as NodeJS.ErrnoException)?.code === 'ENOENT')
      return t.skip('bash is not on PATH to run the registered command');
    assert.ifError(result.error);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    if (configuredRoot === undefined) assert.equal(allBytes(root), empty);
  }
  const hooks = join(root, '.temrax', 'observation', 'operational', 'hooks');
  const files = inboxFiles(hooks);
  assert.equal(files.length, 1);
  const marker = JSON.parse(readFileSync(join(hooks, files[0]!), 'utf8'));
  assert.equal(marker.event, 'SessionStart');
  assert.equal(marker.client, 'claude-code');
});
