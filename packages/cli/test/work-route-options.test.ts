import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { project, removeWorkFixtures } from './support/work.ts';
import { refusalOracle, type Refusal } from './support/work-refusal.ts';
import { gitPath, makeWorld } from './support/world.ts';

after(removeWorkFixtures);

const base = project();
const refused: readonly Refusal[] = [
  [
    'unrepresentable effort',
    'config_refused',
    { models: [{ ...base.models[0], effort: 'bad/effort' }, base.models[1]] },
  ],
  [
    'unsupported effort',
    'invalid_request',
    { models: [{ ...base.models[0], effort: 'unsupported' }, base.models[1]] },
  ],
  [
    'unrepresentable model',
    'invalid_request',
    { models: [{ ...base.models[0], model: 'bad/model' }, base.models[1]] },
  ],
  [
    'no prior job',
    'continuation_invalid',
    {},
    ({ options }) => {
      options['--conversation'] = randomUUID();
    },
  ],
  [
    'answer in worktree',
    'invalid_option',
    {},
    ({ options, f }) => {
      options['--answer'] = join(f.tree, 'answer');
    },
  ],
];

const checkRefusal = refusalOracle();
for (const row of refused)
  test('public refusal and twin: ' + row[0], compiledToyOptions(), (t) => checkRefusal(t, row));

test('work refuses a non-UTF-8 prompt file with prompt_unreadable before starting any worker', async (t) => {
  const world = makeWorld(t);
  const worktree = join(world.root, 'tree');
  mkdirSync(worktree, { recursive: true });
  const invalid = join(world.root, 'invalid-utf8.txt');
  const valid = join(world.root, 'valid-utf8.txt');
  writeFileSync(invalid, Buffer.from([0x61, 0xff, 0x62]));
  writeFileSync(valid, 'valid brief', 'utf8');
  const invoke = (promptFile: string) =>
    run(
      [
        'route',
        '--operation',
        'work',
        '--repository',
        world.repository,
        '--worktree',
        worktree,
        '--base',
        'a'.repeat(40),
        '--role',
        'build',
        '--delivery',
        'D1',
        '--git',
        gitPath(),
        '--codex',
        process.execPath,
        '--prompt-file',
        promptFile,
      ],
      world.host,
    );
  assert.equal(await invoke(invalid), EXIT.refused);
  assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'prompt_unreadable');
  // Valid UTF-8 passes readBrief and moves on to repository configuration loading.
  await invoke(valid);
  assert.notEqual(JSON.parse(world.lines.at(-1)!).refusal, 'prompt_unreadable');
});
