// The job's controls reach the Codex model-evidence lookup: a lookup they stop is a halt of the
// attempt (`limit_exceeded` or `interrupted`), never missing evidence read as another model. The
// native launcher's lookup checks them before and after reading. Fixture launchers only.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nativeLauncher, PathResolutionStopped, withinPathControls } from '../src/index.ts';
import type { AttemptRequest, ModelEvidence } from '../src/index.ts';
import {
  fixtureCodexProvider as codexCliProvider,
  codexStream,
  EXECUTABLE,
  launcher,
  ran,
  readIn,
  THREAD,
  WORKDIR,
} from './support/fixtures.ts';
import { releaseFor } from './support/view.ts';

const request = (fields: Partial<AttemptRequest> = {}): AttemptRequest => ({
  operation: 'review',
  model: 'example-gpt-large',
  effort: 'high',
  prompt: 'Review the change.',
  credential: null,
  release: releaseFor(WORKDIR),
  ...fields,
});

const EVIDENCE: ModelEvidence = {
  model: 'example-gpt-large',
  effort: 'high',
  commands: readIn(WORKDIR),
};

function codexWith(
  lookup: (
    thread: string,
    controls?: { deadline?: number | undefined },
  ) => Promise<ModelEvidence | null>,
) {
  const h = launcher([ran('Logged in using ChatGPT'), ran(codexStream('success'))]);
  const asked: { deadline?: number | undefined }[] = [];
  const adapter = codexCliProvider({
    executable: EXECUTABLE,
    environment: { PATH: '/usr/bin' },
    launch: h.launch,
    modelEvidence: async (thread, controls) => {
      asked.push({ deadline: controls?.deadline });
      return lookup(thread, controls);
    },
  });
  return { adapter, asked };
}

test('codex-cli: a model-evidence lookup the deadline or an abort stops is a halt of the attempt; its twin completes', async () => {
  const deadline = Date.now() + 600_000;
  for (const [reason, outcome] of [
    ['deadline', 'limit_exceeded'],
    ['aborted', 'interrupted'],
  ] as const) {
    const stopped = codexWith(async () => {
      throw new PathResolutionStopped(reason);
    });
    const report = await stopped.adapter.attempt(request({ deadline }));
    assert.equal(report.outcome, outcome, reason);
    assert.equal(report.evidencedModel, null);
    // The lookup got the job's deadline.
    assert.deepEqual(stopped.asked, [{ deadline }]);
  }
  const twin = codexWith(async () => EVIDENCE);
  assert.equal((await twin.adapter.attempt(request({ deadline }))).outcome, 'completed');
  // Any other error of the lookup is no halt: it goes on as before.
  const broken = codexWith(async () => {
    throw new Error('invented lookup failure');
  });
  await assert.rejects(broken.adapter.attempt(request({ deadline })), /invented lookup failure/u);
});

test('the native launcher checks the job controls around its lookup; without them it reads as before', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'temrax-evidence-controls-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const binding = nativeLauncher({ slot: join(home, 'slot'), codexHome: home });
  await assert.rejects(
    binding.modelEvidence(THREAD, { deadline: Date.now() - 1 }),
    (error) => error instanceof PathResolutionStopped && error.reason === 'deadline',
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    binding.modelEvidence(THREAD, { signal: controller.signal }),
    (error) => error instanceof PathResolutionStopped && error.reason === 'aborted',
  );
  // Twin: no record of the thread, within the controls: no evidence, no halt.
  assert.equal(await binding.modelEvidence(THREAD, { deadline: Date.now() + 60_000 }), null);
  assert.equal(await binding.modelEvidence(THREAD), null);
});

test('a lookup whose reading stalls ends at the deadline or the abort at once, and its signal fires', async () => {
  for (const reason of ['deadline', 'aborted'] as const) {
    let seen: AbortSignal | undefined;
    const controller = new AbortController();
    const started = Date.now();
    const waiting = withinPathControls(
      reason === 'deadline' ? { deadline: Date.now() + 30 } : { signal: controller.signal },
      (signal) => {
        seen = signal;
        return new Promise<never>(() => undefined);
      },
    );
    if (reason === 'aborted') setTimeout(() => controller.abort(), 30);
    await assert.rejects(
      waiting,
      (error) => error instanceof PathResolutionStopped && error.reason === reason,
    );
    assert.ok(Date.now() - started < 5_000, reason);
    assert.equal(seen?.aborted, true, reason);
  }
});

test('twin: a lookup that settles within the controls gives its own value or error, and its signal stays quiet', async () => {
  let seen: AbortSignal | undefined;
  const value = await withinPathControls({ deadline: Date.now() + 60_000 }, async (signal) => {
    seen = signal;
    return 'read';
  });
  assert.equal(value, 'read');
  assert.equal(seen?.aborted, false);
  await assert.rejects(
    withinPathControls({ deadline: Date.now() + 60_000 }, async () => {
      throw new Error('invented read failure');
    }),
    /invented read failure/u,
  );
  // A deadline beyond the longest single timer does not end the wait early.
  assert.equal(
    await withinPathControls({ deadline: Date.now() + 2 ** 31 + 60_000 }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return 'late but within';
    }),
    'late but within',
  );
});
