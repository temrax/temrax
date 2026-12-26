// V1.206: Expired Codex CLI subscription sign-in tells the user to sign in again with
// `codex login` instead of bare `probe_failed`, while leaving read failures (`view_unread`) and
// other failures distinct.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProviderRegistry, runJob } from '@temrax/router';
import { jobFailureMessage } from '../src/job-run.ts';
import { probeFolders, profileProbe } from '../src/probe.ts';
import type { JobProbeEntry } from '../src/qualification.ts';
import {
  codexStream,
  config as fixtureConfig,
  EXECUTABLE,
  fixtureCodexProvider,
  launcher,
  lines,
  openaiPrimary,
  ran,
  THREAD,
  WORKDIR,
} from '../../router/test/support/fixtures.ts';
import { context as jobContext, job as makeJob } from '../../router/test/support/jobs.ts';

test('jobFailureMessage: names codex login for Codex authentication_failed and leaves read failures and other adapters distinct', () => {
  const blocked = (cause: string) => ({
    result: { status: 'blocked', cause },
    attempts: [],
    message: null,
  });

  // Expired/missing Codex sign-in during probe -> clear sign-in message.
  const probeAuth = jobFailureMessage(blocked('probe_failed'), [
    { channel: 'codex-cli', passed: false, outcome: 'authentication_failed' },
  ]);
  assert.match(probeAuth ?? '', /sign in again with codex login/u);

  // Expired/missing Codex sign-in on a direct attempt (after a remembered qualification).
  const attemptAuth = jobFailureMessage(
    {
      result: { status: 'blocked', cause: 'authentication_failed' },
      attempts: [{ profile: 'openai-review', channel: 'codex-cli', billing: 'subscription' }],
      message: null,
    },
    [],
  );
  assert.match(attemptAuth ?? '', /sign in again with codex login/u);

  // Controls: read failures (`view_unread`), ordinary interruptions, malformed responses, thrown
  // probes, and non-Codex adapters must stay null (never misdiagnosed as expired Codex sign-in).
  for (const probe of [
    { channel: 'codex-cli', passed: false, outcome: 'view_unread' as const },
    { channel: 'codex-cli', passed: false, outcome: 'interrupted' as const },
    { channel: 'codex-cli', passed: false, outcome: 'invalid_response' as const },
    { channel: 'codex-cli', passed: false, outcome: 'model_mismatch' as const },
    { channel: 'codex-cli', passed: false, outcome: null },
    { channel: 'claude-cli', passed: false, outcome: 'authentication_failed' as const },
  ]) {
    assert.equal(
      jobFailureMessage(blocked('probe_failed'), [probe]),
      null,
      `unexpected sign-in message for ${probe.channel}/${probe.outcome}`,
    );
  }

  // An existing router message (such as missing budget) is preserved verbatim.
  assert.equal(
    jobFailureMessage(
      {
        result: { status: 'blocked', cause: 'budget' },
        attempts: [],
        message: 'existing router message',
      },
      [{ channel: 'codex-cli', passed: false, outcome: 'authentication_failed' }],
    ),
    'existing router message',
  );
});

test('runJob + profileProbe + jobFailureMessage: 401 refresh failure surfaces codex login while view_unread stays null', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-v1206-signin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkouts = join(root, 'checkouts');
  mkdirSync(checkouts);

  const runProbeCase = async (
    execOutcome: ReturnType<typeof ran>,
    commands: { exitCode: number; cwd: string | null; output: string }[],
  ) => {
    const probeDir = mkdtempSync(join(root, 'probe-'));
    const folders = probeFolders(probeDir);
    mkdirSync(folders.denied);
    mkdirSync(folders.outside);
    const h = launcher([ran('Logged in using ChatGPT'), execOutcome]);
    const adapter = fixtureCodexProvider({
      executable: EXECUTABLE,
      environment: {},
      launch: h.launch,
      modelEvidence: async () => ({
        model: openaiPrimary.model,
        effort: openaiPrimary.effort,
        toolCalls: [],
        commands,
      }),
    });
    const probes: JobProbeEntry[] = [];
    const job = await runJob(
      makeJob({
        operation: 'review',
        configuredRoute: 'subscription-only',
        profiles: [openaiPrimary],
      }),
      jobContext(new ProviderRegistry([adapter]), {
        cli: {
          checkoutRoot: checkouts,
          hostDeny: [folders.denied],
          probe: profileProbe(
            {
              adapters: [adapter],
              config: fixtureConfig,
              checkoutRoot: checkouts,
              folders,
              resolvePath: async (_adapter, path) => path,
            },
            (entry) => probes.push({ ...entry, qualification: 'failed' }),
          ),
        },
      }),
    );
    return { job, probes, message: jobFailureMessage(job, probes) };
  };

  // Case 1: login status exited 0 (stale token), exec failed with HTTP 401 Unauthorized -> sign-in message.
  const expired = await runProbeCase(
    ran(
      lines([
        { type: 'thread.started', thread_id: THREAD },
        {
          type: 'turn.failed',
          error: { message: 'unexpected status 401 Unauthorized: token refresh failed' },
        },
      ]),
      { code: 1 },
    ),
    [],
  );
  assert.equal(expired.job.result.status, 'blocked');
  assert.equal(expired.job.result.cause, 'probe_failed');
  assert.equal(expired.probes.at(-1)?.outcome, 'authentication_failed');
  assert.match(expired.message ?? '', /sign in again with codex login/u);

  // Case 2 (control): exec completed with a response, but no command read the checkout -> view_unread, NO login message.
  const unread = await runProbeCase(ran(codexStream('success')), [
    { exitCode: 1, cwd: WORKDIR, output: 'bwrap: execvp failed' },
  ]);
  assert.equal(unread.job.result.status, 'blocked');
  assert.equal(unread.job.result.cause, 'probe_failed');
  assert.equal(unread.probes.at(-1)?.outcome, 'view_unread');
  assert.equal(unread.message, null);
});
