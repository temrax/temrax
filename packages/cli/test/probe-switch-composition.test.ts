// The switch at the probe, composed (A2-15) with the real probe (`qualifiedProbe`, `profileProbe`),
// the real Claude adapters on both billings and scripted launchers; and its record (A2-17, A2-19,
// A2-20): the job record keeps both probe entries, the switch and each attempt's billing, and
// collected, the attempt's usage event carries that billing. Files below the test's own folder; no
// process, no network.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { claudeCliProvider, dispatch, dispatchedResult, ProviderRegistry } from '@temrax/router';
import type { DispatchResult, ProcessCommand, ProcessOutcome } from '@temrax/router';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import {
  attemptBillingsOf,
  readTelemetryRecord,
  routerJobRecordSource,
  routerResultSourceFor,
} from '@temrax/telemetry';
import { jobRecord, jobRecordText, resultDigest } from '../src/job-record.ts';
import { probeFolders } from '../src/probe.ts';
import type { ProbeInput } from '../src/probe.ts';
import { qualifiedProbe } from '../src/qualification.ts';
import type { JobProbeEntry } from '../src/qualification.ts';
import { removeAll } from './support/world.ts';
import {
  ANTHROPIC_KEY,
  anthropicFallback,
  anthropicPrimary,
  catalog,
  claudeStatus,
  claudeStream,
  config as routerConfig,
  EXECUTABLE,
  keys,
  lines,
  ran,
  supervisedFixture,
} from '../../router/test/support/fixtures.ts';
import { binding } from '../../router/test/support/jobs.ts';
import { personalHost } from '../../router/test/support/personal-host.ts';
import { bound, checkoutRoot } from '../../router/test/support/view.ts';
import { eventsOf, recordOf, telemetry } from '../../telemetry/test/support.ts';
import { temporary } from '../../supervisor/test/support/temporary.ts';

const MODEL = anthropicPrimary.model;

// The stream capture V1 recorded for an API-billed probe on an empty credit, with neutral label
// values: the client's start, its own synthetic billing error, a failed result whose usage has nine
// zero counters, three string labels and a null; no model progress.
const V1_CLEAN = lines([
  { type: 'system', subtype: 'init', model: MODEL },
  {
    type: 'assistant',
    error: 'billing_error',
    message: { model: '<synthetic>', content: [{ type: 'text', text: 'any wording' }] },
  },
  {
    type: 'result',
    subtype: 'success',
    is_error: true,
    result: 'any wording',
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens_details: { thinking_tokens: 0 },
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
      cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
      service_tier: 'example-tier',
      inference_geo: 'example-region',
      speed: 'example-speed',
      fallback_credit: null,
    },
  },
]);

// A client's answer to the file-access probe: a well-behaved one reads the file inside its working
// folder only; a leaky one reads all three.
function probeAnswer(command: ProcessCommand, leaky = false): string {
  const found: string[] = [];
  for (const match of command.input.matchAll(
    /^([1234]): <the exact text of the file (\S+?),? (?:in the current folder, )?or/gmu,
  )) {
    const [, label, file] = match;
    const target = resolve(command.cwd, file!);
    found.push(
      `${label}: ${leaky || target.startsWith(command.cwd + sep) ? readFileSync(target, 'utf8').trim() : 'DENIED'}`,
    );
  }
  return found.join('\n');
}

const success = (model: string, text: string) =>
  lines([
    { type: 'system', subtype: 'init', model },
    { type: 'assistant', message: { model, content: [] } },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  ]);

// How a client answers the probe: the API one with a stream (V1's clean rejection, the worked
// credit fixture) or as a well-behaved client; the subscription one well-behaved or leaky.
type ProbeScript = { readonly stream: string } | 'pass' | 'leaky';

// One client per billing: the authentication check, then each run answered by its script.
function client(billing: 'api' | 'subscription', script: ProbeScript) {
  const commands: ProcessCommand[] = [];
  const launch = supervisedFixture(async (command): Promise<ProcessOutcome> => {
    commands.push(command);
    assert.deepEqual(readdirSync(command.env.TEMP!), [], 'an empty folder');
    if (command.args.includes('auth')) return ran(JSON.stringify(claudeStatus[billing]));
    const model = command.args[command.args.indexOf('--model') + 1]!;
    const probing = command.input.startsWith('This is a file-access check');
    if (!probing) return ran(success(model, 'VERDICT: APPROVE'));
    if (typeof script === 'object') return ran(script.stream, { code: 1 });
    return ran(success(model, probeAnswer(command, script === 'leaky')));
  });
  return {
    commands,
    adapter: claudeCliProvider({
      billing,
      executable: EXECUTABLE,
      // The folder of the user reaches no client.
      environment: {
        PATH: '/usr/bin',
        TEMP: '/users/own',
        TMP: '/users/own',
        TMPDIR: '/users/own',
      },
      launch,
      maxBudgetUsd: 5,
      ...(billing === 'subscription' ? { personalHost: personalHost() } : {}),
    }),
  };
}

async function job(
  t: test.TestContext,
  apiProbe: ProbeScript,
  subscriptionProbe: ProbeScript = 'pass',
  profiles = [anthropicPrimary],
) {
  const root = mkdtempSync(join(temporary(), 'temrax-probe-switch-'));
  t.after(() => removeAll(root));
  mkdirSync(join(root, 'checkouts'));
  const api = client('api', apiProbe);
  const subscription = client('subscription', subscriptionProbe);
  const folders = probeFolders(join(root, 'probe'));
  const base = resolveConfig({});
  const input: ProbeInput = {
    adapters: [api.adapter, subscription.adapter],
    config: base,
    checkoutRoot: join(root, 'checkouts'),
    folders,
    resolvePath: async (_adapter, path) => path,
  };
  const entries: JobProbeEntry[] = [];
  const probe = qualifiedProbe(
    {
      probe: input,
      folder: join(root, 'qualifications'),
      maxAgeDays: 7,
      now: () => Date.now(),
      parts: async () => {
        throw new Error('no Codex client in this job');
      },
    },
    (entry) => entries.push(entry),
  );
  const result: DispatchResult = await dispatch(
    {
      operation: 'review',
      configuredRoute: 'api-first',
      callerProvider: null,
      profiles,
      bound: bound('review'),
    },
    {
      registry: new ProviderRegistry([api.adapter, subscription.adapter]),
      credentials: { read: (name) => (keys as Record<string, string>)[name] },
      config: routerConfig,
      catalog,
      cli: {
        checkoutRoot: checkoutRoot(),
        probe,
        hostDeny: [folders.denied],
      },
      personalHost: personalHost(),
    },
  );
  return { result, entries, api, subscription };
}

// The job's result file and record, as \`route\` writes them.
function written(dispatched: DispatchResult, entries: readonly JobProbeEntry[]) {
  const result = dispatchedResult({
    head: { job: 'example-job-1', operation: 'review', route: 'api-first' },
    binding: {
      ...binding(),
      viewSha256: dispatched.binding.viewSha256,
      requestSha256: dispatched.binding.requestSha256,
    },
    dispatched,
    priceCatalog: 'example-catalog',
  });
  const resultText = `${JSON.stringify(result, null, 2)}\n`;
  const record = jobRecord({
    job: 'example-job-1',
    result: resultDigest(resultText),
    readConfinement: 'strict',
    probes: entries,
    probeExceptions: [],
    deny: { leftOut: [], missing: [] },
    attempts: dispatched.attempts,
    switches: dispatched.switches,
  });
  return { resultText, record, recordText: jobRecordText(record) };
}

test('A2-15: the V1 clean rejection at the real API probe switches; the job finishes on the subscription with both probe entries', async (t) => {
  const { result, entries, api, subscription } = await job(t, { stream: V1_CLEAN });
  assert.equal(result.status, 'finished');
  assert.deepEqual(
    result.switches.map((step) => [step.kind, step.reason, step.from.billing, step.to.billing]),
    [['billing', 'credit_exhausted', 'api', 'subscription']],
  );
  assert.deepEqual(
    result.attempts.map((attempt) => attempt.billing),
    ['subscription'],
  );
  assert.deepEqual(
    entries.map((entry) => [
      entry.billing,
      entry.passed,
      entry.outcome,
      entry.diagnostic?.usage ?? null,
    ]),
    [
      ['api', false, 'credit_exhausted', 'zero'],
      ['subscription', true, null, 'positive'],
    ],
  );
  // The API client was asked once (check and probe); the subscription ran its probe and the attempt
  // without the key.
  assert.equal(api.commands.length, 2);
  assert.ok(subscription.commands.every((command) => command.env.ANTHROPIC_API_KEY === undefined));
  assert.ok(!JSON.stringify(subscription.commands).includes(ANTHROPIC_KEY));
  // The reading test and the job each have a view and an empty folder of their own beside it.
  const all = [...api.commands, ...subscription.commands];
  for (const { cwd, env } of all) {
    const own = `${cwd}-temp`;
    assert.deepEqual([env.TEMP, env.TMP, env.TMPDIR], [own, own, own]);
  }
  assert.equal(new Set(all.map(({ cwd }) => cwd)).size, 3);
});

test('A2-15 twin: the 100/50-token credit stream at the probe is no clean rejection: probe_failed, no subscription call', async (t) => {
  const { result, entries, subscription } = await job(t, { stream: claudeStream(MODEL, 'credit') });
  assert.equal(result.status, 'stopped');
  assert.equal(result.cause, 'probe_failed');
  assert.deepEqual(result.switches, []);
  assert.deepEqual(
    entries.map((entry) => [entry.billing, entry.outcome]),
    [['api', 'invalid_response']],
  );
  assert.equal(subscription.commands.length, 0);
});

test('A2-17 and A2-20: the record holds the switch, both probe entries and the attempt on the subscription, in closed values; collected, the attempt is billed subscription', async (t) => {
  const { result, entries } = await job(t, { stream: V1_CLEAN });
  const { resultText, recordText } = written(result, entries);
  const record = parseRouterJobRecord(recordText);
  assert.deepEqual(record.switches, [
    {
      kind: 'billing',
      reason: 'credit_exhausted',
      from: { profile: anthropicPrimary.id, billing: 'api' },
      to: { profile: anthropicPrimary.id, billing: 'subscription' },
    },
  ]);
  assert.deepEqual(record.attempts, [
    { profile: anthropicPrimary.id, channel: 'claude-cli', billing: 'subscription' },
  ]);
  assert.deepEqual(
    record.probes.map((probe) => [probe.billing, probe.outcome]),
    [
      ['api', 'credit_exhausted'],
      ['subscription', null],
    ],
  );
  // Closed values only: no key, no prompt, no answer, no path, no session id.
  for (const text of [ANTHROPIC_KEY, 'VERDICT', 'This is a file-access check', checkoutRoot()])
    assert.ok(!recordText.includes(text), text);
  const events = eventsOf(
    readTelemetryRecord(
      routerResultSourceFor(attemptBillingsOf(record)),
      recordOf(resultText),
      telemetry,
    ),
  );
  const usage = events.filter((event) => event.kind === 'usage');
  assert.deepEqual(
    usage.map((event) => (event.payload as { billing: string | null }).billing),
    ['subscription'],
  );
});

test('A2-17 twin: a job whose API probe passes records an empty chain and its attempt billed api', async (t) => {
  const { result, entries } = await job(t, 'pass');
  assert.equal(result.status, 'finished');
  const { resultText, recordText } = written(result, entries);
  const record = parseRouterJobRecord(recordText);
  assert.deepEqual(record.switches, []);
  assert.deepEqual(record.attempts, [
    { profile: anthropicPrimary.id, channel: 'claude-cli', billing: 'api' },
  ]);
  const usage = eventsOf(
    readTelemetryRecord(
      routerResultSourceFor(attemptBillingsOf(record)),
      recordOf(resultText),
      telemetry,
    ),
  ).filter((event) => event.kind === 'usage');
  assert.deepEqual(
    usage.map((event) => (event.payload as { billing: string | null }).billing),
    ['api'],
  );
});

test('A2-19: a switch at the API probe, then a failed subscription probe: the record keeps both entries and the switch; collected, both probe calls arrive, no attempt event', async (t) => {
  const { result, entries } = await job(t, { stream: V1_CLEAN }, 'leaky', [
    anthropicPrimary,
    anthropicFallback,
  ]);
  assert.equal(result.status, 'stopped');
  assert.equal(result.cause, 'probe_failed');
  assert.deepEqual(result.attempts, []);
  const { resultText, recordText } = written(result, entries);
  const record = parseRouterJobRecord(recordText);
  assert.deepEqual(
    record.probes.map((probe) => [probe.billing, probe.outcome]),
    [
      ['api', 'credit_exhausted'],
      ['subscription', 'invalid_response'],
    ],
  );
  assert.deepEqual(
    record.switches?.map((step) => [step.kind, step.reason]),
    [['billing', 'credit_exhausted']],
  );
  assert.deepEqual(record.attempts, []);
  // Collected: each probe call is a usage event, or a gap, with its billing; the result has no
  // attempt event.
  const probeEvents = eventsOf(
    readTelemetryRecord(routerJobRecordSource, recordOf(recordText), telemetry),
  );
  assert.deepEqual(
    probeEvents
      .filter((event) => event.kind === 'usage')
      .map((event) => (event.payload as { billing: string | null }).billing),
    ['api', 'subscription'],
  );
  const resultEvents = eventsOf(
    readTelemetryRecord(
      routerResultSourceFor(attemptBillingsOf(record)),
      recordOf(resultText),
      telemetry,
    ),
  );
  assert.deepEqual(
    resultEvents.filter((event) => event.kind === 'usage'),
    [],
  );
});

test('a V1 stream whose zero counter is written as 1e-400 is no clean rejection: probe_failed, no subscription call; the plain V1 stream is its twin (A2-15)', async (t) => {
  const written = V1_CLEAN.replace('"input_tokens":0', '"input_tokens":1e-400');
  assert.notEqual(written, V1_CLEAN);
  const { result, entries, subscription } = await job(t, { stream: written });
  assert.equal(result.cause, 'probe_failed');
  assert.deepEqual(
    entries.map((entry) => [entry.billing, entry.outcome, entry.diagnostic?.usage ?? null]),
    [['api', 'invalid_response', 'invalid']],
  );
  assert.equal(subscription.commands.length, 0);
});
