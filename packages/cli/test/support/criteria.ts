import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { deliverProject } from '../../src/deliver.ts';
import type { Host } from '../../src/host.ts';
import { VERIFIED_PROJECT } from './claim-7.ts';
import { setup } from './delivery.ts';
import { git } from './gate-world.ts';

export const stock = 'Criterion units-after: two items remain in stock => 2';
export const countedStock = "await t.test('units-after=' + (5 - 3), () => {});";

export function withInstructions(t: TestContext) {
  return setup(t, 'pass', false, {
    configText: JSON.stringify({
      schemaVersion: 7,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
    files: {
      ...VERIFIED_PROJECT,
      'AGENTS.md': 'Use `Criterion <name>: <request> => <value>` here.\n',
    },
  });
}

export function measured(report: string, name = 'stock') {
  return [
    "import test from 'node:test';",
    "import {appendFileSync} from 'node:fs';",
    "appendFileSync(new URL('../../starts', import.meta.url), 'S');",
    `test('${name}', async (t) => { ${report} });`,
    '',
  ].join('\n');
}

export function commit(work: string, message: string, file?: string, amend = false) {
  if (file !== undefined) writeFileSync(join(work, 'test', 'a.test.mjs'), file);
  git(work, ['add', '--all']);
  git(work, [
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '--allow-empty',
    ...(amend ? ['--amend'] : []),
    '-m',
    message,
  ]);
  return git(work, ['rev-parse', 'HEAD']);
}

export function deliveries({ world, target, row, hostFor }: Awaited<ReturnType<typeof setup>>) {
  const notices: string[] = [];
  const calls = { questions: 0, requests: 0, background: 0 };
  const host: Host = {
    ...hostFor([row]),
    terminal: () => ({
      show: (line) => notices.push(line),
      ask: async () => {
        calls.questions++;
        return null;
      },
    }),
    transport: async () => {
      calls.requests++;
      throw Error('Unexpected provider request');
    },
    background: () => {
      calls.background++;
    },
  };
  async function deliver() {
    row.head = git(world.work, ['rev-parse', 'HEAD']);
    const before = world.world.lines.length;
    const exit = await deliverProject(host, { ...target, head: row.head });
    assert.equal(world.world.lines.length, before + 1);
    return { exit, answer: world.last() };
  }
  return { notices, calls, deliver };
}
