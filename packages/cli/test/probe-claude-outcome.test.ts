// The profile probe with the real Claude adapter on API billing, and a probe that throws inside a
// job: the classified failure, the record entry in closed values, and the job's stop. Fixture
// launchers only: no process, no helper, no network.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import {
  bindRequest,
  buildView,
  claudeCliProvider,
  OUTCOMES,
  PROBE_DIAGNOSTIC,
  readProfiles,
  Secret,
} from '@temrax/router';
import type { ProviderAdapter, ReviewView } from '@temrax/router';
import { UnconfirmedEnd } from '@temrax/supervisor/execution';
import { probeFolders, profileProbe } from '../src/probe.ts';
import type { ProbeEntry, ProbeInput } from '../src/probe.ts';
import { jobRecord, jobRecordText } from '../src/job-record.ts';

// The job record of the given probes, as `route` writes it, without a result.
const recordText = (entries: readonly ProbeEntry[]) =>
  jobRecordText(
    jobRecord({
      job: 'example-job-1',
      result: null,
      readConfinement: 'strict',
      probes: entries,
      probeExceptions: [],
      deny: { leftOut: [], missing: [] },
    }),
  );

import { removeAll } from './support/world.ts';
import {
  ANTHROPIC_KEY,
  ANTHROPIC_KEY_NAME,
  anthropicPrimary,
  claudeStatus,
  claudeStream,
  config as routerConfig,
  EXECUTABLE,
  keys,
  launcher,
  lines,
  ran,
  WORKDIR,
} from '../../router/test/support/fixtures.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { receiver } from '../../router/test/support/receiver.ts';
import { releaseFor } from '../../router/test/support/view.ts';
import { temporary } from '../../supervisor/test/support/temporary.ts';

const MODEL = anthropicPrimary.model;

// The stream of a clean credit rejection: the client's start, its own synthetic error message with
// the billing code, and the failed result without usage.
const CLEAN = lines([
  { type: 'system', subtype: 'init', model: MODEL },
  {
    type: 'assistant',
    error: 'billing_error',
    message: { model: '<synthetic>', content: [{ type: 'text', text: 'any wording' }] },
  },
  { type: 'result', subtype: 'success', is_error: true, result: 'any wording' },
]);

function folder(t: test.TestContext): string {
  const root = mkdtempSync(join(temporary(), 'temrax-probe-claude-'));
  t.after(() => removeAll(root));
  return root;
}

// The request dispatch makes for the Claude CLI on the key: the active profile, the key it holds.
const askClaude = (
  profiles: ReturnType<typeof readProfiles>,
  profile: typeof anthropicPrimary = anthropicPrimary,
) => ({
  adapter: 'claude-cli',
  provider: 'anthropic',
  billing: 'api' as const,
  profile,
  credential: new Secret(ANTHROPIC_KEY),
  profiles,
});

function probeInput(root: string, adapter: ProviderAdapter, overrides: Partial<ProbeInput> = {}) {
  const checkouts = join(root, 'checkouts');
  mkdirSync(checkouts, { recursive: true });
  const folders = probeFolders(join(root, 'probe'));
  const base = resolveConfig({});
  const input: ProbeInput = {
    adapters: [adapter],
    config: base,
    checkoutRoot: checkouts,
    folders,
    resolvePath: async (_adapter, path) => path,
    ...overrides,
  };
  return { input, checkouts, profiles: readProfiles(base.security.readProfile, [folders.denied]) };
}

async function probeClaude(t: test.TestContext, stream: string) {
  const h = launcher([ran(JSON.stringify(claudeStatus.api)), ran(stream, { code: 1 })]);
  const adapter = claudeCliProvider({
    billing: 'api',
    executable: EXECUTABLE,
    environment: { PATH: '/usr/bin' },
    launch: h.launch,
    maxBudgetUsd: 1,
  });
  const { input, profiles } = probeInput(folder(t), adapter);
  const entries: ProbeEntry[] = [];
  const answer = await profileProbe(input, (entry) => entries.push(entry))(askClaude(profiles));
  return { answer, entries, h, adapter };
}

test('A1-3: the clean credit rejection classifies as credit_exhausted at the probe; the 100/50-token fixture as invalid_response', async (t) => {
  const clean = await probeClaude(t, CLEAN);
  assert.deepEqual(clean.answer, { passed: false, outcome: 'credit_exhausted' });
  // Exactly one API-billed authentication call and one API-billed run, both with the key.
  assert.equal(clean.h.commands.length, 2);
  for (const command of clean.h.commands)
    assert.equal(command.env.ANTHROPIC_API_KEY, ANTHROPIC_KEY);
  const worked = await probeClaude(t, claudeStream(MODEL, 'credit'));
  assert.deepEqual(worked.answer, { passed: false, outcome: 'invalid_response' });
  assert.equal(worked.entries[0]!.diagnostic?.usage, 'positive');
  // The same fixture as an ordinary attempt: a credit exhaustion as before.
  const h = launcher([
    ran(JSON.stringify(claudeStatus.api)),
    ran(claudeStream(MODEL, 'credit'), { code: 1 }),
  ]);
  const attempt = await claudeCliProvider({
    billing: 'api',
    executable: EXECUTABLE,
    environment: { PATH: '/usr/bin' },
    launch: h.launch,
    maxBudgetUsd: 1,
  }).attempt({
    operation: 'review',
    model: MODEL,
    effort: 'high',
    prompt: 'Review the change.',
    credential: new Secret(ANTHROPIC_KEY),
    release: releaseFor(WORKDIR),
  });
  assert.equal(attempt.outcome, 'credit_exhausted');
});

test('A1-11: the probe entry holds the profile, the class and the diagnostic in closed values only', async (t) => {
  const { entries } = await probeClaude(t, CLEAN);
  const [entry] = entries;
  assert.ok(entry !== undefined);
  assert.deepEqual(Object.keys(entry).sort(), [
    'billing',
    'call',
    'channel',
    'diagnostic',
    'effort',
    'failed',
    'model',
    'outcome',
    'passed',
    'profile',
    'provider',
    'trace',
  ]);
  assert.equal(entry.profile, anthropicPrimary.id);
  assert.equal(entry.provider, 'anthropic');
  assert.equal(entry.outcome, 'credit_exhausted');
  assert.deepEqual(entry.diagnostic, {
    authentication: 'matched',
    run: 'failed',
    exit: 'nonzero',
    errorCode: 'billing_error',
    progress: 'none',
    usage: 'absent',
  });
  // The written record: schema version 2, every new value from its closed list, no key.
  const text = recordText(entries);
  const record = JSON.parse(text) as { schemaVersion: number; probes: ProbeEntry[] };
  assert.equal(record.schemaVersion, 2);
  for (const probe of record.probes) {
    assert.ok(probe.outcome === null || (OUTCOMES as readonly string[]).includes(probe.outcome));
    assert.ok(probe.diagnostic !== null);
    for (const [name, values] of Object.entries(PROBE_DIAGNOSTIC))
      assert.ok(
        (values as readonly string[]).includes(
          probe.diagnostic[name as keyof typeof probe.diagnostic],
        ),
      );
  }
  assert.ok(!text.includes(ANTHROPIC_KEY));
});

test('A1-11: a diagnostic outside the closed values is not recorded; an adapter without one records null', async (t) => {
  for (const [diagnostic, expected] of [
    [undefined, null],
    [{ authentication: 'matched' }, null],
    [
      {
        authentication: 'matched',
        run: 'failed',
        exit: 'nonzero',
        errorCode: 'Credit balance is too low',
        progress: 'none',
        usage: 'absent',
      },
      null,
    ],
    [
      {
        authentication: 'matched',
        run: 'failed',
        exit: 'nonzero',
        errorCode: 'billing_error',
        progress: 'none',
        usage: 'absent',
        note: 'free text',
      },
      null,
    ],
  ] as const) {
    const adapter: ProviderAdapter = {
      id: 'claude-cli',
      provider: 'anthropic',
      billing: 'api',
      operations: ['review'],
      usageFormat: 'invented',
      readsView: 'checkout',
      async attempt() {
        return {
          outcome: 'unavailable',
          evidencedModel: null,
          usage: null,
          text: null,
          detail: null,
          ...(diagnostic === undefined ? {} : { diagnostic }),
        } as never;
      },
    };
    const { input, profiles } = probeInput(folder(t), adapter);
    const entries: ProbeEntry[] = [];
    await profileProbe(input, (entry) => entries.push(entry))(askClaude(profiles));
    assert.equal(entries[0]!.diagnostic, expected);
    assert.equal(entries[0]!.outcome, 'unavailable');
  }
});

async function view(): Promise<ReviewView> {
  const objects = memoryObjects();
  return buildView({
    objects,
    base: objects.commit({ 'src/app.ts': 'export const answer = 41;\n' }),
    candidate: objects.commit({ 'src/app.ts': 'export const answer = 42;\n' }),
    security: routerConfig.security,
  });
}

// A1-5, extending the router's probe-exception cases with the real probe gate: a throw before the
// child and an unconfirmed end after it each write the failed entry, go on to dispatch, which
// records the probe exception redacted and stops the job `probe_failed`; only the unconfirmed end
// keeps its probe checkout.
test('A1-5: a probe that throws writes its failed entry, keeps the checkout of an unconfirmed end, and the job stops probe_failed', async (t) => {
  for (const kind of ['before-child', 'unconfirmed'] as const) {
    const review = await view();
    const adapter: ProviderAdapter = {
      id: 'claude-cli',
      provider: 'anthropic',
      billing: 'api',
      operations: ['review'],
      usageFormat: 'invented',
      readsView: 'checkout',
      async attempt() {
        throw new UnconfirmedEnd();
      },
    };
    const { input, checkouts } = probeInput(folder(t), adapter, {
      ...(kind === 'before-child'
        ? {
            resolvePath: async () =>
              Promise.reject(new Error(`resolution refused with ${ANTHROPIC_KEY}`)),
          }
        : {}),
    });
    const entries: ProbeEntry[] = [];
    const h = receiver(review, {
      claudeApi: ['complete'],
      probe: profileProbe(input, (entry) => entries.push(entry)),
    });
    const result = await h.run({
      operation: 'review',
      configuredRoute: 'api-first',
      callerProvider: null,
      profiles: [anthropicPrimary],
      bound: bindRequest(review, { operation: 'review', prompt: 'Review the change.' }),
    });
    assert.equal(result.status, 'stopped', kind);
    assert.equal(result.cause, 'probe_failed', kind);
    assert.equal(h.launches.length, 0, kind);
    assert.equal(h.cliCalls.length, 0, kind);
    assert.equal(entries.length, 1, kind);
    assert.deepEqual(
      [entries[0]!.passed, entries[0]!.failed, entries[0]!.outcome, entries[0]!.diagnostic],
      [false, ['attempt'], null, null],
      kind,
    );
    assert.deepEqual(
      result.probeExceptions.map((exception) => [exception.adapter, exception.message]),
      [
        [
          'claude-cli',
          kind === 'unconfirmed'
            ? 'UnconfirmedEnd: end-unconfirmed'
            : 'Error: resolution refused with [REDACTED]',
        ],
      ],
      kind,
    );
    // The view and the folder for temporary files beside it.
    assert.equal(readdirSync(checkouts).length, kind === 'unconfirmed' ? 2 : 0, kind);
  }
});

test('a probe whose adapter started no model call records no call; its twin with the run records the call', async (t) => {
  // An effort the Claude CLI does not take: the adapter refuses before any launch.
  const refused = launcher([]);
  const adapter = claudeCliProvider({
    billing: 'api',
    executable: EXECUTABLE,
    environment: { PATH: '/usr/bin' },
    launch: refused.launch,
    maxBudgetUsd: 1,
  });
  const { input, profiles } = probeInput(folder(t), adapter);
  const entries: ProbeEntry[] = [];
  await profileProbe(input, (entry) => entries.push(entry))(
    askClaude(profiles, { ...anthropicPrimary, effort: 'unknown-effort' }),
  );
  assert.equal(refused.commands.length, 0);
  assert.equal(entries[0]!.call, null);
  // Twin: the clean rejection ran: a call whose usage the client did not report.
  const ran = await probeClaude(t, CLEAN);
  assert.deepEqual(ran.entries[0]!.call, { usage: null });
});
