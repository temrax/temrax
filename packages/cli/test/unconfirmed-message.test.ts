// V1.174: an unconfirmed end names that the command may still be running in both `temrax verify run`
// and `temrax slot run`, while a confirmed stop (SIGTERM or runtime limit) keeps its own message.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  executionRecordText,
  localEvidenceStore,
  type ExecutionRecord,
  type Verification,
} from '@temrax/verify';
import { run } from '../src/cli.ts';
import { cures, runCure } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { unconfirmedEnd } from '../src/red-steps.ts';
import { command, commandWorld, configuration } from './support/test-command.ts';
import { makeWorld } from './support/world.ts';

function verificationWith(executionDigest: string): Verification {
  return {
    execution: {
      outcome: 'executed',
      obligations: [
        {
          step: 'step-1',
          outcome: 'blocked',
          reason: 'interrupted',
          attempts: [
            {
              attempt: 1,
              sequence: 1,
              dispatch: 'a'.repeat(64),
              execution: executionDigest,
              record: null,
              outcome: 'end_unconfirmed',
            },
          ],
        },
      ],
    },
  } as unknown as Verification;
}

function record(outcome: 'end_unconfirmed' | 'ended', cancel: 'requested' | null): string {
  const value: ExecutionRecord = {
    schemaVersion: 1,
    kind: 'verify-execution',
    dispatch: 'a'.repeat(64),
    outcome,
    exit: outcome === 'ended' ? 1 : null,
    failure: null,
    jobDirectory: outcome === 'end_unconfirmed' ? 'locked' : 'free',
    cancel,
    tree: outcome === 'ended' ? 'intact' : 'unknown',
    environment: {
      platform: 'win32',
      arch: 'x64',
      host: 'b'.repeat(64),
      helper: null,
      policy: null,
    },
    endedAt: '2026-12-25T20:00:00.000Z',
  };
  return executionRecordText(value);
}

function findGenerationRequest(root: string): string | null {
  if (!existsSync(root)) return null;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      const found = findGenerationRequest(full);
      if (found !== null) return found;
    } else if (entry.name === 'request' && root.endsWith('generation-1')) {
      return full;
    }
  }
  return null;
}

test('unconfirmedEnd detects end_unconfirmed records and ignores confirmed cancellations', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-v174-unconfirmed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = localEvidenceStore(dir);
  const unconfirmedDigest = await store.put(Buffer.from(record('end_unconfirmed', null)));
  const cancelledDigest = await store.put(Buffer.from(record('ended', 'requested')));
  assert.equal(await unconfirmedEnd(verificationWith(unconfirmedDigest), dir), true);
  assert.equal(await unconfirmedEnd(verificationWith(cancelledDigest), dir), false);
  assert.equal(
    runCure('interrupted', [], undefined, [], [], null, null, process.platform, new Map(), true),
    cures.unconfirmedEnd,
  );
  assert.match(cures.unconfirmedEnd, /command may still be running/u);
  assert.match(
    runCure(
      'interrupted',
      [],
      undefined,
      [],
      [],
      60_000,
      null,
      process.platform,
      new Map(),
      false,
    ) ?? '',
    /one run may take 1 minutes/u,
  );
  assert.equal(
    runCure('interrupted', [], undefined, [], [], null, null, process.platform, new Map(), false),
    null,
  );
});

test('temrax slot run says the command may still be running when the wait ends unconfirmed', async (t) => {
  const world = makeWorld(t);
  const latch = join(world.root, 'latch');
  const done = join(world.root, 'done');
  writeFileSync(latch, 'hold');
  let requestFile: string | null = null;
  t.after(async () => {
    rmSync(latch, { force: true });
    for (const end = Date.now() + 5_000; !existsSync(done) && Date.now() < end;) await delay(50);
    if (requestFile !== null) {
      const receipt = join(dirname(requestFile), 'receipt');
      for (const end = Date.now() + 5_000; !existsSync(receipt) && Date.now() < end;)
        await delay(50);
    }
  });
  const childCode = [
    "const fs = require('node:fs');",
    `const end = Date.now() + 4500;`,
    `const tick = () => { if (!fs.existsSync(${JSON.stringify(latch)}) || Date.now() >= end) { fs.writeFileSync(${JSON.stringify(done)}, '1'); process.exit(0); } setTimeout(tick, 50); };`,
    'tick();',
  ].join(' ');
  const lines: string[] = [];
  const running = run(
    ['slot', 'run', '--cwd', world.root, '--', process.execPath, '-e', childCode],
    { ...world.host, write: (line) => lines.push(line) },
  );
  const stateRoot = placesOf(world.home).state;
  for (const end = Date.now() + 15_000; Date.now() < end; await delay(25)) {
    requestFile = findGenerationRequest(stateRoot);
    if (requestFile !== null) break;
  }
  assert.ok(requestFile !== null, 'expected live generation-1/request record');
  writeFileSync(requestFile, 'corrupt');
  const exit = await running;
  rmSync(latch, { force: true });
  for (const end = Date.now() + 5_000; !existsSync(done) && Date.now() < end;) await delay(50);
  assert.equal(exit, EXIT.jobBlocked);
  const answer = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
  assert.equal((answer.run as { outcome: string }).outcome, 'unconfirmed');
  assert.equal(answer.released, false);
  assert.match(String(answer.message ?? ''), /command may still be running/u);
});

test('temrax verify run names in hint that the command may still be running on end_unconfirmed', async (t) => {
  const latchDir = mkdtempSync(join(tmpdir(), 'temrax-v174-verify-latch-'));
  const latch = join(latchDir, 'hold');
  const done = join(latchDir, 'done');
  writeFileSync(latch, 'hold');
  let requestFile: string | null = null;
  t.after(async () => {
    rmSync(latch, { force: true });
    for (const end = Date.now() + 6_000; !existsSync(done) && Date.now() < end;) await delay(50);
    if (requestFile !== null) {
      const receipt = join(dirname(requestFile), 'receipt');
      for (const end = Date.now() + 5_000; !existsSync(receipt) && Date.now() < end;)
        await delay(50);
    }
    rmSync(latchDir, { recursive: true, force: true });
  });
  const latchTool = [
    "import { existsSync, writeFileSync } from 'node:fs';",
    `const end = Date.now() + 5000;`,
    `const tick = () => { if (!existsSync(${JSON.stringify(latch)}) || Date.now() >= end) { writeFileSync(${JSON.stringify(done)}, '1'); process.exit(0); } setTimeout(tick, 50); };`,
    'tick();',
  ].join('\n');
  const own = configuration([command()]);
  const world = commandWorld(t, { 'tool.mjs': latchTool, 'plan.json': '{}' }, own);
  const stateRoot = placesOf(world.home).state;
  const running = world.verify();
  for (const end = Date.now() + 20_000; Date.now() < end; await delay(25)) {
    requestFile = findGenerationRequest(stateRoot);
    if (requestFile !== null) break;
  }
  assert.ok(requestFile !== null, 'expected live verify generation-1/request record');
  writeFileSync(join(dirname(requestFile), 'read-error'), 'corrupt');
  const { exit, line } = await running;
  rmSync(latch, { force: true });
  for (const end = Date.now() + 6_000; !existsSync(done) && Date.now() < end;) await delay(50);
  assert.equal(exit, EXIT.domainBlocked);
  assert.equal(line.outcome, 'blocked', JSON.stringify(line));
  assert.equal(line.reason, 'interrupted', JSON.stringify(line));
  assert.match(String(line.hint ?? ''), /command may still be running/u);
});
