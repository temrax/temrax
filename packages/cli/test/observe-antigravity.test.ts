import assert from 'node:assert/strict';
import fs, { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  acquireLock,
  fileDestination,
  readJournal,
  streamLayout,
  type ObservationReport,
} from '@temrax/observer';
import { readObserverEvent } from '@temrax/schema/observer-event';
import { run } from '../src/cli.ts';
import { EXIT, type ExitCode } from '../src/outcome.ts';
import { MAIN, observed, PATTERN } from './support/observed.ts';
import { makeWorld } from './support/world.ts';

const adapter = 'antigravity-transcript';
const option = '--antigravity-conversation';
const settings = { namespace: 'toy-watch', freeText: true };
const prompt = 'PrivatePromptCanary';
const path = 'PrivatePathCanary';
const argument = 'PrivateArgumentCanary';
const model = 'PrivateModelCanary';
const conversation = 'PrivateConversationCanary';
const input = {
  step_index: 0,
  created_at: '2030-01-01T01:10:00Z',
  type: 'USER_INPUT',
  source: 'USER_EXPLICIT',
  status: 'DONE',
  content: `${prompt} /example/${path}`,
};
const response = {
  ...input,
  step_index: 1,
  type: 'PLANNER_RESPONSE',
  source: 'MODEL',
  model,
  tool_calls: [{ name: 'invoke_subagent', args: { Subagents: [{ prompt: argument }] } }],
};

function setup(t: TestContext) {
  const world = makeWorld(t);
  const { repository } = observed(world, { schemaVersion: 2, observation: settings });
  const root = join(world.root, 'store');
  mkdirSync(root);
  const folder = join(root, '.temrax', settings.namespace, 'operational');
  const destination = fileDestination(streamLayout(root, settings, 'operational'));
  const brain = join(world.home, '.gemini', 'antigravity', 'brain');
  function transcript(id: string, ...steps: object[]) {
    const directory = join(brain, id);
    const logs = join(directory, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const file = join(logs, 'transcript.jsonl');
    writeFileSync(file, steps.map((step) => JSON.stringify(step)).join('\n') + '\n');
    writeFileSync(join(logs, 'transcript_full.jsonl'), 'ignored\n');
    return { directory, file };
  }
  const collect = async (
    options: string[] = [],
    bindings: string[] = [],
    exit: ExitCode = EXIT.passed,
  ) => {
    const environment = {
      ...world.host.environment,
      TEMRAX_OBS_TOY_WATCH_ROOT: root,
      ...(bindings.length
        ? { TEMRAX_OBS_TOY_WATCH_ANTIGRAVITY_CONVERSATIONS: bindings.join(delimiter) }
        : {}),
    };
    const args = [
      'observe',
      '--repository',
      repository,
      '--main',
      MAIN,
      '--delivery-pattern',
      PATTERN,
    ];
    assert.equal(await run([...args, ...options], { ...world.host, environment }), exit);
    const output = JSON.parse(world.lines.at(-1)!);
    const report: ObservationReport = JSON.parse(
      readFileSync(join(root, output.reportJson), 'utf8'),
    );
    const source = report.run!.sources.find((entry) => entry.adapter === adapter);
    const journal = await readJournal(destination);
    const events = journal.entries
      .map((entry) => entry.event)
      .filter((event) => event.source.adapter === adapter);
    return { report, source, events, appended: output.appended };
  };
  function checkPrivacy() {
    const files = world.listing(root);
    const written = files
      .map((file) => join(root, file))
      .filter((file) => fs.statSync(file).isFile())
      .map((file) => readFileSync(file, 'utf8'));
    const text = JSON.stringify([files, written, world.lines, world.output]);
    for (const canary of [prompt, path, argument, model, conversation])
      assert.ok(!text.includes(canary));
  }
  return { brain, folder, transcript, collect, checkPrivacy };
}

test('only named transcripts are opened, without scanning the client home or placing a work window', async (t) => {
  const { brain, transcript, collect } = setup(t);
  const first = transcript(conversation, input, response);
  const sibling = transcript('unbound', input);
  const reads = t.mock.method(fs, 'readFileSync');
  const opened = t.mock.method(fs, 'openSync');
  const listings = t.mock.method(fs, 'readdirSync');
  syncBuiltinESMExports();
  const belowBrain = (calls: readonly { arguments: readonly unknown[] }[]) =>
    calls.map((call) => String(call.arguments[0])).filter((file) => file.startsWith(brain));
  try {
    const off = await collect();
    assert.equal(off.source, undefined);
    assert.deepEqual(belowBrain([...reads.mock.calls, ...opened.mock.calls]), []);
    const on = await collect([option, first.directory], [sibling.directory]);
    assert.deepEqual(belowBrain([...reads.mock.calls, ...opened.mock.calls]), [first.file]);
    assert.deepEqual(belowBrain(listings.mock.calls), []);
    assert.deepEqual(on.source, {
      adapter,
      read: 1,
      refused: 0,
      lines: 2,
      outside: 0,
      outsideMembers: [],
    });
    // The prompt, the response, the turn that the prompt began and the helper that was called.
    assert.deepEqual(
      on.events.map((event) => event.kind),
      ['time_span', 'gap', 'time_span', 'gap'],
    );
    assert.deepEqual(Object.keys(on.events[0]!.context).sort(), ['client', 'session']);
    assert.deepEqual(on.report.run!.sessions, off.report.run!.sessions);
    assert.deepEqual(on.report.deliveries, off.report.deliveries);
    // The response has no counts here, and its helper has them in another file. These are gaps beside
    // the figures and change none of them.
    const { unattributed, ...figures } = off.report.figures;
    const gapEvents = { 'usage/missing_usage': 2 };
    assert.deepEqual(on.report.figures, {
      ...figures,
      unattributed: { ...unattributed, gapEvents },
    });
    assert.deepEqual(on.report.spec, off.report.spec);
  } finally {
    reads.mock.restore();
    opened.mock.restore();
    listings.mock.restore();
    syncBuiltinESMExports();
  }
});

test('two bound conversations at the same instant stay distinct and replay adds nothing', async (t) => {
  const { transcript, collect } = setup(t);
  const first = transcript('first', input, input);
  const second = transcript('second', input);
  const { events, source } = await collect([], [first.directory, second.directory]);
  assert.equal(source!.read, 2);
  // Each one has its prompt and the start of a turn.
  assert.equal(events.length, 4);
  assert.equal(new Set(events.map((event) => event.eventId)).size, 4);
  const sessions = Map.groupBy(events, (event) => event.context.session);
  assert.deepEqual(
    [...sessions.values()].map((own) => own.length),
    [2, 2],
  );
  assert.equal(new Set(events.map((event) => JSON.stringify(event.payload))).size, 4);
  const again = await collect([option, second.directory, option, first.directory]);
  assert.equal(again.appended, 0);
  assert.deepEqual(again.events, events);
});

test('a missing or linked conversation is a refusal and cannot redirect the reader', async (t) => {
  const { brain, transcript, collect } = setup(t);
  const bound = transcript('bound', input);
  const other = transcript('other', input);
  const linked = join(brain, 'linked');
  symlinkSync(other.directory, linked, 'junction');
  const { source, events } = await collect([], [linked, join(brain, 'missing'), bound.directory]);
  assert.equal(source!.refused, 2);
  assert.equal(source!.read, 1);
  assert.equal(new Set(events.map((event) => event.context.session)).size, 1);
});

test('private values and unknown keys stay out of the inbox, journal, names and output', async (t) => {
  const { folder, transcript, collect, checkPrivacy } = setup(t);
  const { directory } = transcript(conversation, input, response, { ...input, [prompt]: argument });
  const args = [option, directory];
  const kinds = ['gap', 'gap', 'gap', 'time_span', 'time_span'];
  await collect();
  const held = acquireLock(folder, { retired: join(folder, 'retired-locks') });
  assert.equal(held.status, 'acquired');
  try {
    await collect(args, [], EXIT.domainBlocked);
    const inbox = join(folder, 'inbox');
    const queued = readdirSync(inbox)
      .map((name) => readObserverEvent(readFileSync(join(inbox, name), 'utf8')))
      .filter((event) => event.source.adapter === adapter);
    assert.deepEqual(queued.map((event) => event.kind).sort(), kinds);
    checkPrivacy();
  } finally {
    held.lease.release();
  }
  const { source, events } = await collect(args);
  assert.deepEqual(source, {
    adapter,
    read: 1,
    refused: 0,
    lines: 3,
    outside: 1,
    outsideMembers: ['(other)'],
  });
  assert.deepEqual(events.map((event) => event.kind).sort(), kinds);
  checkPrivacy();
});
