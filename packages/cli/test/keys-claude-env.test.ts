import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { makeHost } from './support/world.ts';

test('temrax keys set refuses CLAUDECODE sessions before reaching the hidden prompt', async (t) => {
  const world = makeHost(t, null);
  const project = join(world.root, 'project');
  mkdirSync(join(project, '.git'), { recursive: true });

  const invoke = async (environment: Readonly<Record<string, string | undefined>>) => {
    let asked = 0;
    const host: Host = {
      ...world.host,
      environment: { ...world.host.environment, ...environment },
      terminal: () => ({
        show: () => {},
        ask: async () => assert.fail('a visible question'),
        askHidden: async () => {
          asked += 1;
          return null;
        },
      }),
    };
    const exit = await run(['keys', 'set', 'openai', '--repository', project], host);
    const line = JSON.parse(world.lines.at(-1)!) as { refusal?: string };
    return { exit, asked, refusal: line.refusal };
  };

  const withId = await invoke({
    CLAUDE_CODE_SESSION_ID: '0e1d2c3b-4a59-4687-9a5b-000000000001',
  });
  assert.deepEqual(
    [withId.exit, withId.refusal, withId.asked],
    [EXIT.refused, 'terminal_required', 0],
  );

  const claudeCodeOnly = await invoke({ CLAUDECODE: '1' });
  assert.deepEqual(
    [claudeCodeOnly.exit, claudeCodeOnly.refusal, claudeCodeOnly.asked],
    [EXIT.refused, 'terminal_required', 0],
  );

  // Plain terminal reaches the hidden prompt once and cancels on null input.
  const human = await invoke({});
  assert.deepEqual([human.exit, human.refusal, human.asked], [EXIT.refused, 'cancelled', 1]);
});
