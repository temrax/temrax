// The key parts of a remembered qualification under the job's controls: the version call and the
// installation hashing stopped by the deadline or an abort are a halt (`PathResolutionStopped`),
// never a gap that would start a fresh probe; a call that ran out of its own time limit before the
// job's deadline stays an ordinary gap. Files only below the test's own folder; no process.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PathResolutionStopped } from '@temrax/router';
import type { ProcessOutcome } from '@temrax/router';
import { codexQualificationAnswer, hostInstallationDigest } from '../src/qualification.ts';
import type { PartsSource } from '../src/qualification.ts';

const PROFILE = { model: 'example-model', effort: 'xhigh' };

function folder(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'temrax-qualification-controls-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'codex'), 'invented client\n');
  return root;
}

const outcome = (fields: Partial<ProcessOutcome>): ProcessOutcome => ({
  started: true,
  code: 0,
  stdout: 'codex-cli 0.0.1\n',
  stderr: '',
  aborted: false,
  expired: false,
  ...fields,
});

const sourceOf = (root: string, answer: ProcessOutcome): PartsSource => ({
  executable: join(root, 'codex'),
  launcher: 'native',
  distribution: null,
  platform: process.platform,
  run: async () => answer,
});

const stoppedBy = (reason: 'aborted' | 'deadline') => (error: unknown) =>
  error instanceof PathResolutionStopped && error.reason === reason;

test('installation hashing stopped by the deadline or an abort is a halt; within them it gives the digest', async (t) => {
  const root = folder(t);
  await assert.rejects(
    hostInstallationDigest(root, { deadline: Date.now() - 1 }),
    stoppedBy('deadline'),
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    hostInstallationDigest(root, { signal: controller.signal }),
    stoppedBy('aborted'),
  );
  const digest = await hostInstallationDigest(root, { deadline: Date.now() + 60_000 });
  assert.match(digest ?? '', /^[0-9a-f]{64}$/u);
  assert.equal(await hostInstallationDigest(root), digest);
});

test('the version call stopped by the job is a halt; one that ran out of its own limit is a gap', async (t) => {
  const root = folder(t);
  const expired = outcome({ code: null, stdout: '', expired: true });
  // The job's deadline passed during the call: a halt.
  await assert.rejects(
    codexQualificationAnswer(sourceOf(root, expired), PROFILE, async () => 'b'.repeat(64), {
      deadline: Date.now() - 1,
    }),
    stoppedBy('deadline'),
  );
  // An aborted call: a halt.
  await assert.rejects(
    codexQualificationAnswer(
      sourceOf(root, outcome({ code: null, stdout: '', aborted: true })),
      PROFILE,
      async () => 'b'.repeat(64),
      { deadline: Date.now() + 60_000 },
    ),
    stoppedBy('aborted'),
  );
  // Twin: the call ran out of its own limit while the job's deadline is still ahead: a gap.
  assert.deepEqual(
    (
      await codexQualificationAnswer(sourceOf(root, expired), PROFILE, async () => 'b'.repeat(64), {
        deadline: Date.now() + 60_000,
      })
    ).gap?.reason,
    'version_unreadable',
  );
});

test('a hashing that outlives the deadline is a halt; its twin within the deadline gives the parts', async (t) => {
  const root = folder(t);
  const late = async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return 'b'.repeat(64);
  };
  await assert.rejects(
    codexQualificationAnswer(sourceOf(root, outcome({})), PROFILE, late, {
      deadline: Date.now() + 20,
    }),
    stoppedBy('deadline'),
  );
  const answer = await codexQualificationAnswer(sourceOf(root, outcome({})), PROFILE, late, {
    deadline: Date.now() + 60_000,
  });
  assert.equal(answer.gap, null);
  assert.equal(answer.parts?.installationSha256, 'b'.repeat(64));
});
