import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { once } from '@temrax/core';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';

let reads = 0;
const ask = () =>
  once(
    'lasting',
    ['probe'],
    () => ++reads,
    () => true,
  );

/** A host that asks twice whenever the command reads its home folder. */
function askingHost() {
  const answers: number[] = [];
  const host = {
    platform: process.platform,
    environment: {},
    get home(): string {
      answers.push(ask(), ask());
      throw new Error('stop here');
    },
    write: () => undefined,
    output: () => undefined,
  } as unknown as Host;
  return { host, answers };
}

test('every run of a command has a memory of its own, one after the other and at the same time', async () => {
  const hosts = [askingHost(), askingHost(), askingHost()];
  const start = async ({ host }: (typeof hosts)[number]) => {
    await turn();
    await run(['keys'], host);
  };
  await start(hosts[0]!);
  await Promise.all([start(hosts[1]!), start(hosts[2]!)]);
  const seen = hosts.map(({ answers }) => [...new Set(answers)]);
  assert.deepEqual(
    seen.map((answers) => answers.length),
    [1, 1, 1],
  );
  assert.equal(new Set(seen.flat()).size, 3);
  const later = ask();
  assert.notEqual(ask(), later);
});

test('the command that serves the live page remembers nothing', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-memory-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const { host, answers } = askingHost();
  await run(['ui', '--no-open', '--repository', folder], host);
  assert.ok(answers.length >= 2);
  assert.equal(new Set(answers).size, answers.length);
});
