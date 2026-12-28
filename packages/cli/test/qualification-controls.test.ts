// The key parts of a remembered qualification under the job's controls: the version call and the
// installation hashing stopped by the deadline or an abort are a halt (`PathResolutionStopped`),
// never a gap that would start a fresh probe; a call that ran out of its own time limit before the
// job's deadline stays an ordinary gap. Files only below the test's own folder; no process.
import assert from 'node:assert/strict';
import {
  closeSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  ReadStream,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PathResolutionStopped } from '@temrax/router';
import type { ProcessOutcome } from '@temrax/router';
import {
  codexQualificationAnswer,
  fileDigest,
  hostInstallationDigest,
} from '../src/qualification.ts';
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

test('one large installation file: the deadline or an abort stops its hashing; its twin hashes it whole', async (t) => {
  const root = folder(t);
  // A large file of zeros, made without writing its bytes.
  const big = join(root, 'large-resource');
  const handle = openSync(big, 'w');
  ftruncateSync(handle, 256 * 1024 * 1024);
  closeSync(handle);
  const measure = async (fn: () => Promise<unknown>) => {
    let bytes = 0;
    const origPush = ReadStream.prototype.push;
    ReadStream.prototype.push = function (chunk, encoding) {
      if (chunk !== null && chunk !== undefined) bytes += chunk.length;
      return origPush.call(this, chunk, encoding);
    };
    try {
      await fn();
    } finally {
      ReadStream.prototype.push = origPush;
    }
    return bytes;
  };
  const deadlineBytes = await measure(() =>
    assert.rejects(
      hostInstallationDigest(root, { deadline: Date.now() + 20 }),
      stoppedBy('deadline'),
    ),
  );
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const abortBytes = await measure(() =>
    assert.rejects(
      hostInstallationDigest(root, { signal: controller.signal }),
      stoppedBy('aborted'),
    ),
  );
  const wholeBytes = await measure(async () => {
    assert.match(
      (await hostInstallationDigest(root, { deadline: Date.now() + 600_000 })) ?? '',
      /^[0-9a-f]{64}$/u,
    );
  });
  // The halts come with their controls, not after the whole file.
  assert.ok(wholeBytes >= 256 * 1024 * 1024, `expected full file read, got ${wholeBytes}`);
  assert.ok(
    deadlineBytes < wholeBytes && abortBytes < wholeBytes,
    `${deadlineBytes} ${abortBytes} ${wholeBytes}`,
  );
});

test('a file digest whose signal fired reads no further; its twin gives the digest', async (t) => {
  const root = folder(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(fileDigest(join(root, 'codex'), controller.signal), { name: 'AbortError' });
  assert.match(
    await fileDigest(join(root, 'codex'), new AbortController().signal),
    /^[0-9a-f]{64}$/u,
  );
});

test('an installation digest that never answers ends at the deadline; its twin answers in time', async (t) => {
  const root = folder(t);
  await assert.rejects(
    codexQualificationAnswer(
      sourceOf(root, outcome({})),
      PROFILE,
      () => new Promise<never>(() => undefined),
      {
        deadline: Date.now() + 30,
      },
    ),
    stoppedBy('deadline'),
  );
  assert.equal(
    (
      await codexQualificationAnswer(
        sourceOf(root, outcome({})),
        PROFILE,
        async () => 'b'.repeat(64),
        {
          deadline: Date.now() + 60_000,
        },
      )
    ).parts?.installationSha256,
    'b'.repeat(64),
  );
});
