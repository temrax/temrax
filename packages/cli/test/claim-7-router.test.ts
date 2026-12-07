// Claim 7 (REQ-OBS-001, REQ-ROUTER-001) on the real seam between router and observer. The router
// has no observer code path; the two meet only in the repository (files below the observation
// namespace, refs below its prefix, the Git objects behind them) and in the environment. So one
// repository and one commit pair are reviewed by `temrax route` (the real supervisor, an invented
// Claude CLI, no network) in each observer state, while the real observer writes into the
// namespace before the job and during each model call. Exit, `result.json` bytes, answer, summary
// line and the review request must be equal; the only field allowed to differ is derived from two
// runs without an observer. The other parts of claim 7 are claim-7-verify-run.test.ts,
// claim-7-verify-replay.test.ts and claim-7-default-predicate.test.ts; the observer states are in
// support/claim-7.ts.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { ObservationDestinationKind } from '@temrax/core/observation';
import { readJournal } from '@temrax/observer';
import { parseResult } from '@temrax/schema';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import {
  ALL_STATES,
  DESTINATIONS,
  INBOX_NAME,
  STEP,
  STREAM,
  destinationOf,
  entries,
  git,
  namespaceSnapshot,
  prepare,
  stepsOf,
  type State,
  type Step,
} from './support/claim-7.ts';
import { claudeStub } from './support/stub-cli.ts';
import type { Stub, StubBehaviour } from './support/stub-cli.ts';
import { gitPath, makeWorld } from './support/world.ts';
import type { World } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

const PROMPT = 'Review the change to example.ts and answer with a verdict line.';

interface RouteRun {
  readonly exit: number;
  readonly result: string;
  readonly answer: string | null;
  readonly summary: Record<string, unknown>;
  readonly requests: readonly string[];
  readonly modelCalls: number;
}

function routeArgs(world: World, executable: string, candidate = world.candidate): string[] {
  return [
    'route',
    '--repository',
    world.repository,
    '--base',
    world.base,
    '--candidate',
    candidate,
    '--role',
    'reviewer',
    '--prompt-file',
    join(world.root, 'prompt.txt'),
    '--result',
    join(world.root, 'result.json'),
    '--answer',
    join(world.root, 'answer.txt'),
    '--git',
    gitPath(),
    '--claude',
    executable,
    '--route',
    'subscription-only',
  ];
}

// One router job; result and answer always at the same paths, removed after they were read.
async function route(
  world: World,
  stub: Stub,
  environment: Record<string, string>,
  candidate = world.candidate,
): Promise<RouteRun> {
  const before = stub.calls().length;
  const host = { ...world.host, environment: { ...world.host.environment, ...environment } };
  const exit = await run(routeArgs(world, stub.executable, candidate), host);
  const resultFile = join(world.root, 'result.json');
  const answerFile = join(world.root, 'answer.txt');
  const result = readFileSync(resultFile, 'utf8');
  parseResult(result);
  const answer = existsSync(answerFile) ? readFileSync(answerFile, 'utf8') : null;
  rmSync(resultFile);
  rmSync(answerFile, { force: true });
  const calls = stub.calls().slice(before);
  // Model calls carry `--model`; `--version` and `auth status` do not.
  const model = calls.filter((call) => call.args.includes('--model'));
  return {
    exit,
    result,
    answer,
    summary: JSON.parse(world.lines.at(-1)!) as Record<string, unknown>,
    requests: model.filter((call) => call.input.includes(PROMPT)).map((call) => call.input),
    modelCalls: model.length,
  };
}

// The members of two JSON objects whose values differ.
const differing = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]),
  );

// Replaces the job id, and only it, in the raw result text: the id must occur exactly once.
function normalised(text: string): string {
  const job = (JSON.parse(text) as { job: string }).job;
  const quoted = JSON.stringify(job);
  assert.equal(text.split(quoted).length, 2, 'the job id occurs once');
  return text.replace(quoted, '"<job>"');
}

const comparable = (runResult: RouteRun) => ({
  exit: runResult.exit,
  result: normalised(runResult.result),
  answer: runResult.answer,
  summary: { ...runResult.summary, job: '<job>' },
  requests: runResult.requests,
});

// What the observer step reported in each state, per destination: emit outcomes, then collect.
const EXPECTED_STEP: Record<
  Exclude<State, 'absent'>,
  Record<ObservationDestinationKind, string>
> = {
  healthy: { file: 'written,written:collected', 'git-ref': 'written,written:collected' },
  'destination-unwritable': { file: 'failed,failed:failed', 'git-ref': 'failed,failed:failed' },
  'journal-corrupt': {
    file: 'written,written:journal_broken',
    'git-ref': 'written,written:journal_broken',
  },
  'inbox-failing': { file: 'failed,failed:failed', 'git-ref': 'failed,failed:failed' },
  'invalid-record': { file: 'written,written:collected', 'git-ref': 'written,written:collected' },
};

const stepLine = (step: Step) => `${step.emitted.join(',')}:${step.collected}`;

// A prompt that embeds a raw diff has no bound view: the job is refused before any model call and
// its result is written from the job's head alone.
const RAW_DIFF =
  'diff --git a/example.ts b/example.ts\n--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n';

const JOBS: readonly {
  readonly name: string;
  readonly behaviour: StubBehaviour;
  readonly prompt: string;
  readonly exit: number;
  readonly modelCalls: boolean;
  readonly states: readonly State[];
}[] = [
  {
    name: 'an approving review',
    behaviour: { billing: 'subscription', answer: 'VERDICT: APPROVE' },
    prompt: PROMPT,
    exit: EXIT.passed,
    modelCalls: true,
    states: ALL_STATES,
  },
  {
    name: 'a review that requests changes',
    behaviour: { billing: 'subscription', answer: 'VERDICT: REQUEST_CHANGES' },
    prompt: PROMPT,
    exit: EXIT.domainBlocked,
    modelCalls: true,
    states: ALL_STATES,
  },
  {
    name: 'a job blocked by a failed profile probe',
    behaviour: { billing: 'subscription', answer: 'VERDICT: APPROVE', leaky: true },
    prompt: PROMPT,
    exit: EXIT.jobBlocked,
    modelCalls: true,
    states: ALL_STATES,
  },
  {
    name: 'a job refused before any model call',
    behaviour: { billing: 'subscription', answer: 'VERDICT: APPROVE' },
    prompt: `${PROMPT}\n${RAW_DIFF}`,
    exit: EXIT.jobBlocked,
    modelCalls: false,
    states: ALL_STATES,
  },
];

// The gap events the collector wrote for refused inbox records, as `reason` per destination.
async function inboxGaps(root: string, destination: ObservationDestinationKind) {
  const journal = await readJournal(destinationOf(root, destination));
  return journal.entries
    .map((entry) => entry.event)
    .filter((event) => event.kind === 'gap' && event.source.adapter === 'observer-inbox')
    .map((event) => (event.kind === 'gap' ? event.payload.reason : null))
    .sort();
}

test(
  'claim 7: router results are equal with an absent, a healthy and a broken observer',
  helperOptions(),
  async (t) => {
    const world = makeWorld(t);
    const repository = world.repository;
    const outcomes = join(world.root, 'observer-outcomes.jsonl');
    const stub = claudeStub(join(world.root, 'claude'), JOBS[0]!.behaviour);

    for (const job of JOBS) {
      // Two runs without any observer: whatever differs between them is all that may be normalised.
      writeFileSync(join(world.root, 'prompt.txt'), job.prompt);
      stub.behave(job.behaviour);
      prepare(repository, 'absent', outcomes);
      const first = await route(world, stub, {});
      const second = await route(world, stub, {});
      assert.equal(first.exit, job.exit, job.name);
      assert.deepEqual(differing(JSON.parse(first.result), JSON.parse(second.result)), ['job']);
      assert.deepEqual(differing(first.summary, second.summary), ['job']);
      assert.deepEqual([first.answer, first.requests], [second.answer, second.requests]);
      assert.deepEqual(comparable(second), comparable(first));
      // The router itself never writes into the namespace.
      assert.ok(!existsSync(join(repository, '.temrax')));
      assert.equal(git(repository, 'for-each-ref', 'refs/temrax/'), '');
      const baseline = comparable(first);
      const view = (JSON.parse(first.result) as { binding: { viewSha256: string } | null }).binding;

      for (const state of job.states) {
        const extra = prepare(repository, state, outcomes);
        const before = stepsOf(outcomes).length;
        const tips = await Promise.all(DESTINATIONS.map((kind) => entries(repository, kind)));
        const prepared = namespaceSnapshot(repository);
        if (state === 'healthy') {
          // The namespace holds both journals, the journal ref and its commits before the job.
          assert.deepEqual(tips, [4, 4]);
          assert.notEqual(git(repository, 'for-each-ref', 'refs/temrax/'), '');
        }
        stub.behave({ ...job.behaviour, during: { script: STEP, args: [repository, outcomes] } });
        const observedRun = await route(world, stub, extra);
        // The observer ran during every model call of the job, and did what its state allows.
        const during = stepsOf(outcomes).slice(before);
        assert.equal(observedRun.modelCalls > 0, job.modelCalls, `${job.name}, ${state}`);
        assert.equal(during.length, observedRun.modelCalls, `${job.name}, ${state}`);
        for (const steps of during)
          assert.deepEqual(
            Object.fromEntries(steps.map((step) => [step.destination, stepLine(step)])),
            EXPECTED_STEP[state as Exclude<State, 'absent'>],
            `${job.name}, ${state}`,
          );
        if (state === 'healthy') {
          // Both journal tips advanced while the job held its bound view.
          const after = await Promise.all(DESTINATIONS.map((kind) => entries(repository, kind)));
          assert.deepEqual(after, [4 + 2 * during.length, 4 + 2 * during.length]);
        }
        if (state === 'invalid-record' && job.modelCalls) {
          // The first collect (file) discloses both records and removes the invalid one; the
          // record of the unknown version stays in the inbox and is disclosed in the Git journal too.
          assert.deepEqual(await inboxGaps(repository, 'file'), [
            'invalid_record',
            'unknown_format_version',
          ]);
          assert.deepEqual(await inboxGaps(repository, 'git-ref'), ['unknown_format_version']);
        }
        if (!job.modelCalls)
          // No model call, so no observer step ran, and the router wrote nothing: every path, byte
          // and ref of the namespace is as it was prepared.
          assert.deepEqual(namespaceSnapshot(repository), prepared, `${job.name}, ${state}`);
        // Equal: exit, result bytes but the job id, answer, summary and the review request.
        assert.deepEqual(comparable(observedRun), baseline, `${job.name}, ${state}`);
        assert.deepEqual(
          (JSON.parse(observedRun.result) as { binding: unknown }).binding,
          view,
          `${job.name}, ${state}`,
        );
      }
    }

    // The comparison is not blind: a byte changed outside the job id is a difference.
    writeFileSync(join(world.root, 'prompt.txt'), PROMPT);
    stub.behave(JOBS[0]!.behaviour);
    prepare(repository, 'absent', outcomes);
    const reference = await route(world, stub, {});
    const text = reference.result;
    const at = text.indexOf('"viewSha256"') + '"viewSha256": "'.length;
    const changed = `${text.slice(0, at)}${text[at] === '0' ? '1' : '0'}${text.slice(at + 1)}`;
    assert.notEqual(normalised(changed), normalised(text));
    // A candidate that commits a namespace file is another candidate: its view hash differs. The
    // router reads committed objects only; it does not consult the namespace declaration.
    git(repository, 'checkout', '--quiet', '--detach', world.candidate);
    mkdirSync(join(repository, ...STREAM), { recursive: true });
    writeFileSync(join(repository, ...STREAM, 'committed.txt'), 'invented\n');
    git(repository, 'add', '--force', '--', '.temrax');
    git(repository, 'commit', '--quiet', '--no-gpg-sign', '-m', 'invented namespace file');
    const twin = await route(world, stub, {}, git(repository, 'rev-parse', 'HEAD'));
    const binding = (runResult: RouteRun) =>
      (JSON.parse(runResult.result) as { binding: { viewSha256: string } }).binding.viewSha256;
    assert.equal(twin.exit, EXIT.passed);
    assert.notEqual(binding(twin), binding(reference));
  },
);

test(
  'the namespace snapshot sees every change: an inbox file, refs, a folder turned link, packed ref name bytes',
  helperOptions(),
  (t) => {
    const world = makeWorld(t);
    const repository = world.repository;
    const outcomes = join(world.root, 'observer-outcomes.jsonl');
    prepare(repository, 'invalid-record', outcomes);
    const records = namespaceSnapshot(repository);
    assert.deepEqual(namespaceSnapshot(repository), records);
    rmSync(join(repository, ...STREAM, 'inbox', INBOX_NAME(1)));
    assert.notDeepEqual(namespaceSnapshot(repository), records);
    prepare(repository, 'journal-corrupt', outcomes);
    const corrupt = namespaceSnapshot(repository);
    const garbage = join(repository, '.git', 'refs', 'temrax', 'observation', 'garbage');
    writeFileSync(garbage, 'another text that is no object id\n');
    const changedRef = namespaceSnapshot(repository);
    assert.notDeepEqual(changedRef, corrupt);
    git(repository, 'update-ref', 'refs/temrax/observation/operational/journal', world.base);
    assert.notDeepEqual(namespaceSnapshot(repository), changedRef);
    // The namespace folder moved aside and replaced by a link to it: every path below it reads the
    // same through the link, but the folder itself is now a link.
    prepare(repository, 'invalid-record', outcomes);
    const folder = namespaceSnapshot(repository);
    const moved = join(world.root, 'moved-namespace');
    renameSync(join(repository, '.temrax'), moved);
    symlinkSync(moved, join(repository, '.temrax'), 'junction');
    assert.notDeepEqual(namespaceSnapshot(repository), folder);
    // A packed ref whose name ends in a byte that is not UTF-8, renamed to another such byte with
    // the same object: both names would decode to the same replacement character.
    prepare(repository, 'absent', outcomes);
    const packed = (last: number) =>
      Buffer.concat([
        Buffer.from(`${world.base} refs/temrax/observation/name`),
        Buffer.from([last, 10]),
      ]);
    writeFileSync(join(repository, '.git', 'packed-refs'), packed(0x80));
    const first = namespaceSnapshot(repository);
    writeFileSync(join(repository, '.git', 'packed-refs'), packed(0x81));
    assert.notDeepEqual(namespaceSnapshot(repository), first);
    rmSync(join(repository, '.git', 'packed-refs'));
  },
);
