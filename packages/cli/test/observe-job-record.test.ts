// `temrax observe --router-job-records` end to end on the invented project: a job record is read
// with its result, its probe calls are journaled and valued, and the result's inferred probe-gate
// gap is then not read again (no double count); a pin-11 probe record and a malformed record are
// gaps and leave the inferred gap in place; a record whose result is not handed over waits; a
// record without a result (doctor) is journaled without a delivery.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { attemptCost, bundledCatalog, priceEntry } from '@temrax/pricing';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { MAIN, observed, PATTERN, type Observed } from './support/observed.ts';
import { makeWorld, type World } from './support/world.ts';

const V2 = { schemaVersion: 2, observation: { predicate: 'merged-router-approval' } };

function args(project: Observed): string[] {
  return [
    'observe',
    '--repository',
    project.repository,
    '--main',
    MAIN,
    '--root',
    project.store,
    '--delivery-pattern',
    PATTERN,
    '--router-results',
    project.runs,
    '--router-job-records',
    project.runs,
    '--expect',
    'router-result',
  ];
}

const last = (world: World) => JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
const reportOf = (root: string, line: Record<string, unknown>): ObservationReport =>
  JSON.parse(readFileSync(join(root, line.reportJson as string), 'utf8'));
const digestOf = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

// The probe call of the Codex CLI that the approval's result shows one probe gate for: priced as
// the writer prices it, on the subscription, so its paid amount is unknown.
const COST = attemptCost(
  { input_tokens: 1200, output_tokens: 300 },
  priceEntry(bundledCatalog, 'gpt-6.1-sol'),
  'subscription',
);
const PROBE = {
  channel: 'codex-cli',
  billing: 'subscription',
  provider: 'openai',
  profile: 'example-codex',
  model: 'gpt-6.1-sol',
  effort: 'xhigh',
  passed: true,
  failed: [],
  trace: null,
  outcome: null,
  diagnostic: null,
  call: {
    usage: { inputTokens: 1200, outputTokens: 300 },
    priceCatalog: 'example-catalog',
    apiEquivalentCostUsd: COST.apiEquivalentUsd,
    amountPaidUsd: COST.amountPaidUsd,
  },
};

const jobRecord = (result: string | null, probes: readonly object[] = [PROBE]) =>
  `${JSON.stringify({
    schemaVersion: 2,
    kind: 'router-job-record',
    job: randomUUID(),
    result,
    readConfinement: 'strict',
    probes,
    probeExceptions: [],
    deny: { leftOut: [], missing: [] },
  })}\n`;

function put(folder: string, name: string, text: string): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), text);
}

const gapsOf = (report: ObservationReport, prefix: string) =>
  report.gaps
    .filter((gap) => gap.adapter !== undefined && gap.adapter.startsWith(prefix))
    .map((gap) => [gap.id, gap.adapter, gap.key, gap.records]);

async function observe(t: test.TestContext, prepare: (project: Observed) => void) {
  const world = makeWorld(t);
  const project = observed(world, V2);
  prepare(project);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const line = last(world);
  return { line, report: reportOf(project.store, line) };
}

test('A1c-1 and A1c-4: a result with its job record journals and values the probe call, and its probe gate is not inferred again', async (t) => {
  const { report, line } = await observe(t, (project) =>
    put(
      join(project.runs, 'approve'),
      'job-record.json',
      jobRecord(digestOf(join(project.runs, 'approve', 'result.json'))),
    ),
  );
  assert.ok(
    report.run!.sources.some(
      (source) =>
        source.adapter === 'router-job-record' && source.read === 1 && source.refused === 0,
    ),
  );
  // The probe call's paid amount on the subscription is a cost gap; no inferred probe-gate gap.
  assert.deepEqual(gapsOf(report, 'router-job-record'), [
    ['source_gap', 'router-job-record', 'cost/missing_cost', 1],
  ]);
  assert.deepEqual(gapsOf(report, 'router-probe-gate'), []);
  // The delivery values the probe call beside the transcript and the attempt: one more than without.
  const [toy] = report.deliveries;
  assert.equal(toy!.cost.valued, 4);
  assert.equal(line.routerJobRecordsAwaiting, 0);
});

test('A1c-4 twin: the same result without its job record keeps the inferred probe-gate gap, once', async (t) => {
  const { report } = await observe(t, () => undefined);
  assert.deepEqual(gapsOf(report, 'router-probe-gate'), [
    ['probe_gate_cost', 'router-probe-gate', 'cost/missing_cost', 1],
  ]);
  assert.equal(report.deliveries[0]!.cost.valued, 3);
});

test('A1c-3 twin and A1c-6: a pin-11 probe record and a malformed record are gaps, and the inferred probe-gate gap stays once', async (t) => {
  const pin11 = `${JSON.stringify({
    schemaVersion: 1,
    readConfinement: 'strict',
    probes: [
      {
        channel: 'codex-cli',
        billing: 'subscription',
        model: 'gpt-6.1-sol',
        effort: 'xhigh',
        passed: true,
        failed: [],
        trace: null,
        qualification: 'qualified',
      },
    ],
    probeExceptions: [],
    deny: { leftOut: [], missing: [] },
  })}\n`;
  const { report } = await observe(t, (project) => {
    put(join(project.runs, 'approve'), 'probe-record.json', pin11);
    put(join(project.runs, 'broken'), 'job-record.json', '{"schemaVersion":2,"kind":');
  });
  assert.deepEqual(gapsOf(report, 'router-probe-gate'), [
    ['probe_gate_cost', 'router-probe-gate', 'cost/missing_cost', 1],
  ]);
  const own = gapsOf(report, 'router-job-record');
  assert.ok(
    own.some(([, , key]) => key === 'source/unknown_format_version'),
    JSON.stringify(own),
  );
  assert.ok(own.every(([id]) => id === 'source_gap'));
  assert.equal(report.deliveries[0]!.cost.valued, 3);
});

test('a job record whose result is not handed over waits; one without a result (doctor) is journaled without a delivery', async (t) => {
  const { report, line } = await observe(t, (project) => {
    put(join(project.runs, 'elsewhere'), 'job-record.json', jobRecord('d'.repeat(64)));
    put(join(project.runs, 'doctor'), 'job-record.json', jobRecord(null));
  });
  assert.equal(line.routerJobRecordsAwaiting, 1);
  // The doctor's probe call is journaled (its paid amount a gap) but belongs to no delivery.
  assert.deepEqual(gapsOf(report, 'router-job-record'), [
    ['source_gap', 'router-job-record', 'cost/missing_cost', 1],
  ]);
  assert.equal(report.deliveries[0]!.cost.valued, 3);
  // The probe gate of the approval stays inferred: no job record names its result.
  assert.deepEqual(gapsOf(report, 'router-probe-gate'), [
    ['probe_gate_cost', 'router-probe-gate', 'cost/missing_cost', 1],
  ]);
});

test('a result observed before its job record: the later record still replaces the inferred probe-gate gap', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  // First run: the result alone; its probe gate is inferred and journaled.
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const first = reportOf(project.store, last(world));
  assert.deepEqual(gapsOf(first, 'router-probe-gate'), [
    ['probe_gate_cost', 'router-probe-gate', 'cost/missing_cost', 1],
  ]);
  assert.equal(first.deliveries[0]!.cost.valued, 3);
  // Second run: the job record arrives; the journal keeps the gap, the report no longer counts it.
  put(
    join(project.runs, 'approve'),
    'job-record.json',
    jobRecord(digestOf(join(project.runs, 'approve', 'result.json'))),
  );
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const second = reportOf(project.store, last(world));
  assert.deepEqual(gapsOf(second, 'router-probe-gate'), []);
  assert.equal(second.deliveries[0]!.cost.valued, 4);
});
