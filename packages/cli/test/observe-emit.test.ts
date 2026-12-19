// Recorded operation lines and their refused twins. With an explicit configuration, emission needs
// no Git repository, client or running collector in single-user mode. The ordinary file collector owns every journal write.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { observationDefaults } from '@temrax/core/observation';
import {
  analyze,
  buildReport,
  collect,
  defaultPredicate,
  fileDestination,
  readJournal,
  renderReport,
  reportVersion2,
  reportVersion3,
  journalLines,
  streamLayout,
} from '@temrax/observer';
import { attributeUsage } from '@temrax/telemetry';
import { event, routerResult, sha256 } from '../../observer/test/support/events.ts';
import { bundledCatalog, checkCatalog } from '@temrax/pricing';
import { parseObserverEvent } from '@temrax/schema/observer-event';
import { run } from '../src/cli.ts';
import { processHost, type Host } from '../src/host.ts';
import examples from './fixtures/observe-emit-v1.json' with { type: 'json' };

const recordedAt = '2030-03-02T08:00:00.000Z';
const later = '2030-03-02T08:01:30.000Z';
const stream = 'operational';
const settings = { ...observationDefaults, namespace: 'toy-watch', freeText: true };
const source = { adapter: 'observe-emit', adapterVersion: 1, formatVersion: '1' };

function setup(t: TestContext) {
  const repository = realpathSync.native(mkdtempSync(join(tmpdir(), 'emit-')));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const root = join(repository, 'store');
  mkdirSync(root);
  const config = join(repository, 'temrax.config.json');
  writeFileSync(config, JSON.stringify({ schemaVersion: 6, observation: settings }));
  const folder = join(root, '.temrax', settings.namespace, stream);
  const inbox = join(folder, 'inbox');
  const stderr: string[] = [];
  const stdout: string[] = [];
  const host: Host = {
    ...processHost(),
    home: repository,
    environment: {
      TEMRAX_OBS_REPOSITORY: repository,
      TEMRAX_OBS_TOY_WATCH_ROOT: root,
      TEMRAX_OBS_TOY_WATCH_ROUTER_RESULTS: join(root, 'missing'),
    },
    now: () => new Date(recordedAt),
    write: (line) => stdout.push(line),
    output: (channel, bytes) =>
      (channel === 'stderr' ? stderr : stdout).push(Buffer.from(bytes).toString()),
  };
  const emit = async (args: string[], overrides: Partial<Host> = {}) => {
    assert.equal(
      await run(['observe', 'emit', '--config-dir', repository, ...args], {
        ...host,
        ...overrides,
      }),
      0,
    );
    assert.deepEqual(stdout, []);
  };
  const destination = fileDestination(streamLayout(root, settings, stream));
  const drain = async (assignmentRoles: readonly string[] = []) => {
    const result = await collect({ root, settings, stream, destination, assignmentRoles });
    assert.equal(result.status, 'collected');
    const journal = await readJournal(destination);
    assert.deepEqual([journal.invalid, journal.outOfChain], [0, 0]);
    return journal.entries.map((entry) => entry.event);
  };
  const report = async () => {
    const journalLines = await Array.fromAsync(destination.lines());
    const analysis = analyze({
      journalLines,
      attribution: { attributed: [] },
      deliveries: [{ delivery: 'TOY.1', merges: [] }],
      predicate: defaultPredicate,
      catalog: bundledCatalog,
      expectedSources: [source.adapter],
    });
    return buildReport({
      journalLines,
      analysis,
      observedAt: later,
      stream,
      otherStreamEntries: 0,
      run: null,
    });
  };
  return { emit, drain, report, stderr, config, folder, inbox, repository };
}

for (const { kind, args, invalid, context, payload } of examples) {
  test(`emit ${kind}: one inbox file, one journal entry, invalid twin gives only a gap`, async (t) => {
    const { emit, drain, stderr, folder, inbox } = setup(t);
    await emit(['--kind', kind, ...args.split(' ')]);
    assert.deepEqual(stderr, []);
    assert.deepEqual(readdirSync(folder), ['inbox']);
    const files = readdirSync(inbox);
    assert.equal(files.length, 1);
    const event = parseObserverEvent(readFileSync(join(inbox, files[0]!), 'utf8'));
    assert.deepEqual(event, {
      schemaVersion: 1,
      kind,
      context,
      payload,
      source,
      stream,
      eventId: event.eventId,
      occurredAt: recordedAt,
      observedAt: recordedAt,
    });
    assert.deepEqual(await drain(), [event]);
    // A replay at a later observation time still names the same fact.
    await emit([...args.split(' '), '--kind', kind, '--at', recordedAt, '--format-version', '1'], {
      now: () => new Date(later),
    });
    assert.deepEqual(await drain(), [event]);
    await emit(['--kind', kind, ...invalid.split(' ')]);
    assert.deepEqual(stderr, ['observe emit: invalid_record\n']);
    const entries = await drain();
    assert.equal(entries.length, 2);
    assert.deepEqual(entries[0], event);
    assert.equal(entries[1]!.kind, 'gap');
    assert.deepEqual(entries[1]!.payload, {
      dimension: 'source',
      reason: 'invalid_record',
      records: 1,
    });
  });
}

test('a reviewer span assigns the response once and only router reviews contribute to the review part', () => {
  const session = sha256('review-session');
  const delivery = 'TOY.1';
  const model = 'invented-reviewer';
  const catalog = checkCatalog({
    schemaVersion: 1,
    models: {
      [model]: {
        provider: 'openai',
        inputPerMillion: 1,
        outputPerMillion: 1,
        reasoningPerMillion: 1,
        containerSmallPerSession: 0,
        source: 'https://example.invalid/prices',
        retrievedAt: '2026-01-01',
      },
    },
  });
  const edges = (['start', 'end'] as const).map((edge) =>
    event(
      'time_span',
      { span: sha256('review'), phase: 'review', activity: 'work', edge, waitReason: null },
      {
        adapter: source.adapter,
        at: edge === 'start' ? recordedAt : later,
        context: { session, delivery, role: 'reviewer' },
      },
    ),
  );
  const response = event(
    'usage',
    {
      provider: 'openai',
      model,
      billing: 'api',
      tokens: { input: 0, cachedInput: 0, cacheWrite: 0, output: 1000000, reasoning: 0 },
    },
    { adapter: 'codex-rollout', at: '2030-03-02T08:00:30Z', context: { session } },
  );
  const routed = routerResult(
    'routed-review',
    {
      operation: 'review',
      status: 'finished',
      verdict: 'approve',
      findings: { blocker: 0, major: 0, minor: 0 },
    },
    [{ model, input: 0, output: 3000000, recordedUsd: null }],
    { delivery, run: 'toy-run' },
  );
  for (const withRouter of [false, true]) {
    const { lines, refused } = journalLines(
      null,
      [...edges, response, ...(withRouter ? routed : [])],
      later,
      false,
    );
    assert.equal(refused, 0);
    const attribution = attributeUsage(lines);
    assert.deepEqual(attribution.attributed, [
      { eventId: response.eventId, unit: { delivery, role: 'reviewer' } },
    ]);
    const analysis = analyze({
      journalLines: lines,
      attribution,
      catalog,
      predicate: defaultPredicate,
      deliveries: [{ delivery, merges: [] }],
      expectedSources: [],
    });
    const current = buildReport({
      analysis,
      journalLines: lines,
      stream,
      observedAt: later,
      otherStreamEntries: 0,
      run: null,
    });
    for (const view of [current, reportVersion3(current), reportVersion2(current)]) {
      const row = view.deliveries[0]!;
      assert.equal(row.cost.valued, withRouter ? 2 : 1);
      assert.equal(row.cost.maxUsd, withRouter ? '4.000000000' : '1.000000000');
      assert.equal(row.costByPart.review!.maxUsd, withRouter ? '3.000000000' : null);
      assert.equal(row.costShares.review, withRouter ? 750000 : null);
    }
  }
});

test('a named mark and a declared class survive collection without opening work spans', async (t) => {
  const { emit, drain, stderr, report } = setup(t);
  const mark = ['--kind', 'mark', '--name', 'trial'];
  await emit(mark);
  await emit([...mark, '--at', recordedAt.replace('.000Z', 'Z')], { now: () => new Date(later) });
  await emit(['--kind', 'size', '--delivery', 'TOY.1', '--size', 'M']);
  assert.deepEqual(stderr, []);
  const journal = await drain();
  assert.equal(journal.length, 2);
  const result = await report();
  assert.deepEqual(
    result.processComparisons.windows.map((window) => window.boundary),
    [{ kind: 'mark', name: 'trial', at: recordedAt }],
  );
  assert.equal(result.deliveries[0]!.process.sizeClass, 'M');
  assert.equal(result.deliveries[0]!.time.openSpans, 0);
  assert.deepEqual(result.deliveries[0]!.coverage.operations, []);
});

test('a mark takes only a name and a size declaration takes only a delivery and class', async (t) => {
  const { emit, drain, stderr, report } = setup(t);
  for (const args of [
    ['--kind', 'mark', '--name', 'some free text'],
    ['--kind', 'mark', '--name', 'a/path'],
    ['--kind', 'mark', '--name', 'trial', '--delivery', 'TOY.1'],
    ['--kind', 'size', '--delivery', 'TOY.1', '--size', 'XL'],
    ['--kind', 'size', '--size', 'M'],
    ['--kind', 'mark', '--name', 'trial', '--format-version', '2'],
  ])
    await emit(args);
  const entries = await drain();
  assert.equal(entries.length, 6);
  assert.ok(entries.every((entry) => entry.kind === 'gap'));
  assert.doesNotMatch(JSON.stringify([entries, stderr]), /some free text|a\/path|trial/u);
  assert.equal(stderr.at(-1), 'observe emit: unknown_format_version\n');
  const result = await report();
  assert.deepEqual(result.processComparisons.windows, []);
  assert.equal(result.deliveries[0]!.process.sizeClass, null);
});

const span = examples.find((example) => example.kind === 'time_span')!;

for (const [field, listed, typo] of [
  ['role', 'architect', 'architekt'],
  ['phase', 'planning', 'reveiw'],
] as const) {
  test(`a misspelt ${field} is refused both at emit and in a recorded inbox line`, async (t) => {
    const { emit, drain, report, inbox, stderr } = setup(t);
    const args = ['--kind', span.kind, ...span.args.split(' ')];
    await emit(args.map((arg) => (arg === listed ? typo : arg)));
    assert.deepEqual(stderr, ['observe emit: invalid_record\n']);
    const [gap] = await drain();
    assert.equal(gap!.kind, 'gap');
    assert.deepEqual(gap!.payload, { dimension: 'source', reason: 'invalid_record', records: 1 });
    assert.ok(!JSON.stringify(gap).includes(typo));

    // An older writer could put either spelling in a schema-valid inbox line.
    await emit(args);
    const path = join(inbox, readdirSync(inbox)[0]!);
    const line = readFileSync(path, 'utf8').replace(`"${listed}"`, `"${typo}"`);
    assert.equal(parseObserverEvent(line).kind, 'time_span');
    writeFileSync(path, line);
    const refused = await drain();
    assert.deepEqual(
      refused.map((event) => event.kind),
      ['gap', 'gap'],
    );
    assert.deepEqual(refused[1]!.payload, gap!.payload);
    assert.ok(!JSON.stringify(refused).includes(typo));
    const result = await report();
    assert.deepEqual(result.deliveries[0]!.coverage.operations, []);
    assert.equal(result.deliveries[0]!.time.openSpans, 0);
    assert.deepEqual(result.spec.cuts[0]!.secondsByRole, {});

    // The rejected line never claimed the valid event's ID.
    await emit(args);
    const valid = (await drain())[2]!;
    assert.equal(valid.kind, 'time_span');
    assert.deepEqual(valid.context, span.context);
    assert.deepEqual(valid.payload, span.payload);
  });
}

test('an additional role must be in the project assignments at emission and collection', async (t) => {
  const { emit, drain, config, stderr } = setup(t);
  const role = 'design-review';
  const args = ['--kind', span.kind, ...span.args.replace('architect', role).split(' ')];
  await emit(args);
  assert.deepEqual(stderr, ['observe emit: invalid_record\n']);
  assert.equal((await drain())[0]!.kind, 'gap');
  writeFileSync(
    config,
    JSON.stringify({
      schemaVersion: 6,
      observation: settings,
      router: { assignments: [{ role, profiles: ['example'] }] },
      models: [{ id: 'example', provider: 'toy', family: 'toy', model: 'toy', effort: 'high' }],
    }),
  );
  await emit(args);
  assert.equal((await drain())[1]!.kind, 'gap');
  await emit(args);
  const recorded = (await drain([role]))[2]!;
  assert.equal(recorded.kind, 'time_span');
  assert.equal(recorded.context.role, role);
  assert.equal(stderr.length, 1);
});

test('equivalent UTC spellings count one intervention, preserving finer instants and calendar checks', async (t) => {
  const { emit, drain, report, inbox, stderr } = setup(t);
  const args = ['--kind', 'intervention', ...examples[0]!.args.split(' '), '--at'];
  for (const at of ['2030-03-02T08:00:00Z', recordedAt, '2030-03-02T08:00:00.000000000Z'])
    await emit([...args, at]);
  const events = readdirSync(inbox).map((file) =>
    parseObserverEvent(readFileSync(join(inbox, file), 'utf8')),
  );
  assert.equal(events.length, 3);
  assert.equal(new Set(events.map((event) => event.eventId)).size, 1);
  assert.ok(events.every((event) => event.occurredAt === recordedAt));
  assert.equal((await drain()).length, 1);
  assert.deepEqual((await report()).deliveries[0]!.interventions, {
    state: 'recorded',
    byClass: { correction: 2 },
  });
  for (const suffix of ['1234', '123400', '123400001'])
    await emit([...args, `2030-03-02T08:00:00.${suffix}Z`]);
  assert.equal((await drain()).length, 3);
  await emit([...args, '2030-02-30T08:00:00Z']);
  assert.deepEqual(stderr, ['observe emit: invalid_record\n']);
  assert.equal((await drain())[3]!.kind, 'gap');
});

test('the report joins operation edges to a cut, counts once and distinguishes no SPEC from unknown', async (t) => {
  const { emit, drain, report, stderr } = setup(t);
  for (const { kind, args } of examples) {
    await emit(['--kind', kind, ...args.split(' ')]);
    if (kind === 'spec_run' || kind === 'time_span')
      await emit(['--kind', kind, ...args.replace('start', 'end').split(' '), '--at', later]);
  }
  await emit(['--kind', 'delivery_cut', '--delivery', 'TOY.2', '--no-spec']);
  await emit(['--kind', 'intervention', '--delivery', 'TOY.3', '--class', 'stop', '--count', '1']);
  assert.deepEqual(stderr, []);
  await drain();
  const result = await report();
  const [one, two, three] = result.deliveries;
  assert.deepEqual(
    result.deliveries.map((row) => row.origin),
    [
      { link: 'cut', cut: 'plan-3' },
      { link: 'no_spec', cut: null },
      { link: 'unknown', cut: null },
    ],
  );
  assert.deepEqual(one!.interventions, { state: 'recorded', byClass: { correction: 2 } });
  assert.deepEqual(two!.interventions, { state: 'unknown' });
  assert.deepEqual(three!.interventions, { state: 'recorded', byClass: { stop: 1 } });
  assert.deepEqual(one!.coverage.operations, [
    'amendment',
    'delivery_cut',
    'intervention',
    'spec_run.end',
    'spec_run.start',
    'time_span.end',
    'time_span.start',
  ]);
  assert.deepEqual(two!.coverage.operations, ['delivery_cut']);
  assert.deepEqual(three!.coverage.operations, ['intervention']);
  assert.equal(one!.time.secondsByPhase.planning, 90);
  const [cut] = result.spec.cuts;
  assert.deepEqual(cut!.secondsByRole, { architect: 90 });
  assert.equal(cut!.runs.closed, 1);
  assert.equal(cut!.runs.seconds, 90);
  assert.equal(cut!.amendments.late_question.avoidable, 1);
  assert.match(renderReport(result), /operations amendment, delivery_cut, intervention/u);
});

test('a version outside the reading and an absent origin are gaps, never a count or no SPEC', async (t) => {
  const { emit, drain, report, stderr } = setup(t);
  await emit(['--kind', 'intervention', ...examples[0]!.args.split(' '), '--format-version', '2']);
  await emit(['--kind', 'delivery_cut', '--delivery', 'TOY.1']);
  assert.deepEqual(stderr, [
    'observe emit: unknown_format_version\n',
    'observe emit: invalid_record\n',
  ]);
  const events = await drain();
  assert.deepEqual(
    events.map((event) => event.kind),
    ['gap', 'gap'],
  );
  const result = await report();
  const [one] = result.deliveries;
  assert.deepEqual(one!.origin, { link: 'unknown', cut: null });
  assert.deepEqual(one!.interventions, { state: 'unknown' });
  assert.deepEqual(one!.coverage.operations, []);
  assert.equal(one!.coverage.complete, false);
  assert.deepEqual(one!.coverage.gapEvents, {
    'source/unknown_format_version': 1,
    'source/invalid_record': 1,
  });
  assert.ok(result.gaps.some((gap) => gap.id === 'origin_unknown' && gap.records === 1));
});

test('only the operation fields pass, even with free text on, and no diagnostic echoes input', async (t) => {
  const { emit, drain, stderr, repository } = setup(t);
  const canary = 'invented private text';
  const good = ['--kind', 'intervention', ...examples[0]!.args.split(' ')];
  for (const args of [
    [...good, '--note', canary],
    [...good, '--class', canary],
    [...good, '--count'],
    ['--kind', 'usage'],
    ['--kind', 'spec_run', '--cut', repository, '--edge', 'end'],
    [...good, '--subject', 'amendment'],
    [...good, '--format-version', canary],
    ...['0', '1.5', '1e2', '9007199254740992'].map((count) => [...good.slice(0, -1), count]),
  ]) {
    const before = stderr.length;
    await emit(args);
    assert.equal(stderr.length, before + 1);
  }
  const events = await drain();
  assert.ok(events.length > 0 && events.every((event) => event.kind === 'gap'));
  for (const value of [canary, repository]) {
    assert.ok(!stderr.join('').includes(value));
    assert.ok(!JSON.stringify(events).includes(JSON.stringify(value)));
  }
});

test('an identifier refused by the inbox filter leaves one gap without the attribution', async (t) => {
  const { emit, drain, stderr } = setup(t);
  const canary = ['xox', 'b-', 'exampleonly'].join('');
  await emit(['--kind', 'delivery_cut', '--delivery', canary, '--no-spec']);
  assert.deepEqual(stderr, ['observe emit: secret_value\n']);
  const events = await drain();
  assert.equal(events.length, 1);
  assert.equal(events[0]!.kind, 'gap');
  assert.deepEqual(events[0]!.context, {});
  assert.ok(!JSON.stringify(events).includes(canary));
});

test('emit uses the named stream and root without waiting for a collector', async (t) => {
  const { emit, stderr, repository, folder } = setup(t);
  const external = join(repository, 'other-store');
  const target = join(external, '.temrax', settings.namespace, 'evaluation');
  mkdirSync(join(target, 'collector.lock'), { recursive: true });
  await emit([
    '--repository',
    repository,
    '--root',
    external,
    '--stream',
    'evaluation',
    '--kind',
    'time_span',
    '--role',
    'author',
    '--phase',
    'review',
    '--edge',
    'start',
    '--span',
    'r1',
    '--wait-reason',
    'owner',
    '--delivery',
    'TOY.1',
  ]);
  assert.deepEqual(stderr, []);
  assert.ok(!existsSync(folder));
  const inbox = join(target, 'inbox');
  const event = parseObserverEvent(readFileSync(join(inbox, readdirSync(inbox)[0]!), 'utf8'));
  assert.equal(event.stream, 'evaluation');
  assert.deepEqual(event.payload, {
    span: 'r1',
    edge: 'start',
    phase: 'review',
    activity: 'wait',
    waitReason: 'owner',
  });
});

test('inbox, configuration, option, clock and diagnostic failures all leave the caller successful', async (t) => {
  const { emit, stderr, config, folder, inbox } = setup(t);
  const args = ['--kind', 'intervention', ...examples[0]!.args.split(' ')];
  mkdirSync(folder, { recursive: true });
  writeFileSync(inbox, 'occupied');
  await emit(args);
  assert.equal(readFileSync(inbox, 'utf8'), 'occupied');
  writeFileSync(config, '{');
  await emit(args);
  await emit(args, { environment: {} });
  await emit(args, {
    now: () => {
      throw new Error('clock');
    },
  });
  assert.deepEqual(stderr, [
    'observe emit: inbox write failed\n',
    'observe emit: config_refused\n',
    'observe emit: missing_option\n',
    'observe emit: observation failed\n',
  ]);
  await emit([], {
    output: () => {
      throw new Error('closed');
    },
  });
});
