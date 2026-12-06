// Claim 7 (REQ-OBS-001, REQ-ROUTER-001) on the real seam between router and observer. The router
// has no observer code path; the two meet only in the repository (files below the observation
// namespace, refs below its prefix, the Git objects behind them) and in the environment. So one
// repository and one commit pair are reviewed by `temrax route` (the real supervisor, an invented
// Claude CLI, no network) in each observer state, while the real observer writes into the
// namespace before the job and during each model call. Exit, `result.json` bytes, answer, summary
// line and the review request must be equal; the only field allowed to differ is derived from two
// runs without an observer. Recorded verification results are replayed through the observer in
// each state, and an invalid record is excluded and disclosed while `observe` and the router go on.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { observationDefaults } from '@temrax/core/observation';
import type { ObservationDestinationKind } from '@temrax/core/observation';
import {
  collect,
  createInbox,
  openDestination,
  readJournal,
  streamLayout,
  type ObservationReport,
} from '@temrax/observer';
import { parseResult } from '@temrax/schema';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import { readRecordFile, readTelemetryRecord, verifyResultSource } from '@temrax/telemetry';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { createPrivateFolder } from '../src/places.ts';
import { MAIN, observed, PATTERN, type Observed } from './support/observed.ts';
import { claudeStub } from './support/stub-cli.ts';
import type { Stub, StubBehaviour } from './support/stub-cli.ts';
import { gitPath, makeWorld } from './support/world.ts';
import type { World } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

const PROMPT = 'Review the change to example.ts and answer with a verdict line.';
const STEP = fileURLToPath(new URL('./support/observer-step.ts', import.meta.url));
const DESTINATIONS: readonly ObservationDestinationKind[] = ['file', 'git-ref'];
const NAMESPACE = ['.temrax', 'observation'];
const STREAM = [...NAMESPACE, 'operational'];
// An observation variable of the default namespace (prefix `TEMRAX_OBS_OBSERVATION_`).
const VARIABLE = 'TEMRAX_OBS_OBSERVATION_EXAMPLE';
// Inbox names the collector reads (`inboxFilePattern`).
const INBOX_NAME = (serial: number) =>
  `${String(1893456000000 + serial).padStart(16, '0')}-1-${String(serial).padStart(6, '0')}-0123456789abcdef.json`;

type State =
  | 'absent'
  | 'healthy'
  | 'destination-unwritable'
  | 'journal-corrupt'
  | 'inbox-failing'
  | 'invalid-record';

const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 'Example Author',
  GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Example Author',
  GIT_COMMITTER_EMAIL: 'author@example.invalid',
};

function git(repository: string, ...args: string[]): string {
  // Git's warnings (a ref that holds no object id) stay out of the test output.
  return execFileSync(gitPath(), ['-C', repository, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: GIT_ENV,
  }).trim();
}

const settingsOf = (destination: ObservationDestinationKind) => ({
  ...observationDefaults,
  destination,
});
const destinationOf = (root: string, destination: ObservationDestinationKind) =>
  openDestination(streamLayout(root, settingsOf(destination), 'operational'), destination);

// The number of journal entries of a destination; `null` when the journal cannot be read.
async function entries(root: string, destination: ObservationDestinationKind) {
  try {
    return (await readJournal(destinationOf(root, destination))).entries.length;
  } catch {
    return null;
  }
}

interface Step {
  readonly destination: ObservationDestinationKind;
  readonly emitted: readonly string[];
  readonly collected: string;
}

// Runs one observer step as its own program, as the invented CLI does during a model call.
function observerStep(root: string, outcomes: string): void {
  execFileSync(process.execPath, [STEP, root, outcomes], { stdio: 'ignore', windowsHide: true });
}

function stepsOf(outcomes: string): Step[][] {
  if (!existsSync(outcomes)) return [];
  return readFileSync(outcomes, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Step[]);
}

// Everything observation holds in a repository, as comparable lines, byte for byte. Each node is
// judged without following a link: the namespace folder and the `refs/temrax` folder themselves
// and every path below them, with its kind (missing, link with its target, folder, file with the
// SHA-256 of its bytes, other); names are kept as their bytes (hex), so a name that is not UTF-8
// compares exactly. The packed refs below the prefix and what Git lists there (exit status and
// output) are kept as raw bytes too.
function namespaceSnapshot(root: string): string[] {
  const lines: string[] = [];
  const node = (path: Buffer, label: string): void => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) lines.push(`${label} missing`);
    else if (stat.isSymbolicLink())
      lines.push(`${label} link ${readlinkSync(path, { encoding: 'buffer' }).toString('hex')}`);
    else if (stat.isDirectory()) {
      lines.push(`${label}/`);
      for (const name of readdirSync(path, { encoding: 'buffer' }).sort(Buffer.compare))
        node(Buffer.concat([path, Buffer.from(sep), name]), `${label}/${name.toString('hex')}`);
    } else if (stat.isFile()) lines.push(`${label} file ${sha256(readFileSync(path))}`);
    else lines.push(`${label} other`);
  };
  node(Buffer.from(join(root, '.temrax')), '.temrax');
  node(Buffer.from(join(root, '.git', 'refs', 'temrax')), 'refs/temrax');
  const packed = join(root, '.git', 'packed-refs');
  if (lstatSync(packed, { throwIfNoEntry: false })) {
    const bytes = readFileSync(packed);
    for (let at = 0; at < bytes.length;) {
      const end = bytes.indexOf(10, at) < 0 ? bytes.length : bytes.indexOf(10, at);
      const line = bytes.subarray(at, end);
      if (line.includes('refs/temrax/')) lines.push(`packed ${line.toString('hex')}`);
      at = end + 1;
    }
  }
  const listed = spawnSync(
    gitPath(),
    ['-C', root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/temrax/'],
    { env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  lines.push(`listed ${listed.status} ${listed.stdout.toString('hex')}`);
  return lines;
}

// Removes every trace of observation from the repository: the namespace folder and its refs.
function clearNamespace(root: string): void {
  rmSync(join(root, '.temrax'), { recursive: true, force: true });
  rmSync(join(root, '.git', 'refs', 'temrax'), { recursive: true, force: true });
  assert.equal(git(root, 'for-each-ref', 'refs/temrax/'), '');
}

// Puts the namespace of `root` into a state; returns the host environment's extra variables.
function prepare(root: string, state: State, outcomes: string): Record<string, string> {
  clearNamespace(root);
  rmSync(outcomes, { force: true });
  const stream = join(root, ...STREAM);
  switch (state) {
    case 'absent':
      return {};
    case 'healthy':
      observerStep(root, outcomes);
      observerStep(root, outcomes);
      return { [VARIABLE]: 'invented' };
    case 'destination-unwritable':
      mkdirSync(join(root, ...NAMESPACE), { recursive: true });
      writeFileSync(stream, 'not a folder\n');
      return {};
    case 'journal-corrupt': {
      observerStep(root, outcomes);
      // The file journal misses a segment; the Git journal's history is not linear; one ref below
      // the namespace holds no object id and one names an object that does not exist.
      const journal = join(stream, 'journal');
      writeFileSync(join(journal, '0000000000000007.jsonl'), '{}\n');
      const ref = 'refs/temrax/observation/operational/journal';
      const merge = git(
        root,
        'commit-tree',
        git(root, 'rev-parse', `${ref}^{tree}`),
        '-p',
        git(root, 'rev-parse', ref),
        '-p',
        git(root, 'rev-parse', 'HEAD'),
        '-m',
        'invented merge',
      );
      git(root, 'update-ref', ref, merge);
      const refs = join(root, '.git', 'refs', 'temrax', 'observation');
      writeFileSync(join(refs, 'garbage'), 'not an object id\n');
      writeFileSync(join(refs, 'missing'), `${'5'.repeat(40)}\n`);
      return {};
    }
    case 'inbox-failing':
      mkdirSync(stream, { recursive: true });
      writeFileSync(join(stream, 'inbox'), 'not a folder\n');
      return {};
    case 'invalid-record': {
      const inbox = join(stream, 'inbox');
      mkdirSync(inbox, { recursive: true });
      writeFileSync(join(inbox, INBOX_NAME(1)), '{"schemaVersion":1,\n');
      writeFileSync(join(inbox, INBOX_NAME(2)), '{"schemaVersion":2,"kind":"usage"}\n');
      return {};
    }
  }
}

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

const ALL_STATES: readonly State[] = [
  'healthy',
  'destination-unwritable',
  'journal-corrupt',
  'inbox-failing',
  'invalid-record',
];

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

test(
  'claim 7: recorded verification results replayed through the observer stay unchanged in every state',
  helperOptions(),
  async (t) => {
    const world = makeWorld(t);
    const repository = world.repository;
    const outcomes = join(world.root, 'observer-outcomes.jsonl');
    const results = join(world.root, 'verify-results');
    mkdirSync(results);
    const recorded = readFileSync(
      new URL('../../telemetry/test/fixtures/verify-result-recorded.json', import.meta.url),
    );
    writeFileSync(join(results, 'recorded.json'), recorded);
    const snapshot = () =>
      readdirSync(results)
        .sort()
        .map((name) => [name, sha256(readFileSync(join(results, name)))]);
    const original = snapshot();
    const context = {
      stream: 'operational' as const,
      observedAt: '2030-01-01T00:00:00.000Z',
      context: {},
    };
    const expected: Record<Exclude<State, 'absent'>, readonly [string, string]> = {
      healthy: ['written', 'collected'],
      'destination-unwritable': ['failed', 'failed'],
      'journal-corrupt': ['written', 'journal_broken'],
      'inbox-failing': ['failed', 'failed'],
      'invalid-record': ['written', 'collected'],
    };
    for (const state of ['absent', ...ALL_STATES] as const) {
      prepare(repository, state, outcomes);
      if (state !== 'absent') {
        // The observer reads the recorded result as the verify-result source and journals it.
        const record = readRecordFile(results, join(results, 'recorded.json'), 1024 * 1024);
        const lines = readTelemetryRecord(verifyResultSource, record, context);
        for (const destination of DESTINATIONS) {
          const settings = settingsOf(destination);
          const inbox = createInbox({ root: repository, settings });
          const emitted = lines.map((line) => inbox.emit(JSON.parse(line)).status);
          const collected = await collect({
            root: repository,
            settings,
            stream: 'operational',
            destination: destinationOf(repository, destination),
          });
          assert.deepEqual(
            [[...new Set(emitted)].join(','), collected.status],
            expected[state],
            `${state}, ${destination}`,
          );
          if (state === 'healthy') {
            const journal = await readJournal(destinationOf(repository, destination));
            const outcome = journal.entries.find(
              (entry) => entry.event.kind === 'verification_outcome',
            );
            assert.equal(
              outcome?.event.kind === 'verification_outcome' && outcome.event.payload.candidate,
              '6'.repeat(40),
            );
          }
        }
      }
      // The recorded results are byte-identical and their folder holds the same files.
      assert.deepEqual(snapshot(), original, state);
    }
  },
);

test(
  'an invalid record is excluded and disclosed in the report while the delivery is judged as before',
  helperOptions(),
  async (t) => {
    const world = makeWorld(t);
    const project = observed(world, {
      schemaVersion: 2,
      observation: { predicate: 'merged-router-approval' },
    });
    const args = [
      'observe',
      '--repository',
      project.repository,
      '--main',
      MAIN,
      '--delivery-pattern',
      PATTERN,
      '--router-results',
      project.runs,
    ];
    const report = (): ObservationReport => {
      const line = JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
      return JSON.parse(readFileSync(join(project.repository, line.reportJson as string), 'utf8'));
    };
    const results = () =>
      readdirSync(project.runs, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const path = join(entry.parentPath, entry.name);
          return [path, sha256(readFileSync(path))];
        })
        .sort();
    assert.equal(await run(args, world.host), EXIT.passed);
    const clean = report();

    // An inbox record that is not JSON, one of an unknown version, and a router result that is not
    // JSON.
    const inbox = join(project.repository, ...STREAM, 'inbox');
    writeFileSync(join(inbox, INBOX_NAME(1)), '{"schemaVersion":1,\n');
    writeFileSync(join(inbox, INBOX_NAME(2)), '{"schemaVersion":2,"kind":"usage"}\n');
    mkdirSync(join(project.runs, 'broken'));
    writeFileSync(join(project.runs, 'broken', 'result.json'), '{"schemaVersion":1,\n');
    const before = results();
    assert.equal(await run(args, world.host), EXIT.passed);
    const line = JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
    assert.equal(line.collect, 'collected');
    const disclosed = report();
    const gap = (adapter: string, key: string) =>
      disclosed.gaps.find((entry) => entry.adapter === adapter && entry.key === key)?.records;
    assert.equal(gap('observer-inbox', 'source/invalid_record'), 1);
    assert.equal(gap('observer-inbox', 'source/unknown_format_version'), 1);
    assert.equal(gap('router-result', 'source/invalid_record'), 1);
    // The delivery is judged exactly as without the invalid records.
    assert.deepEqual(disclosed.deliveries, clean.deliveries);
    assert.deepEqual(
      disclosed.figures.costPerCheckedDelivery,
      clean.figures.costPerCheckedDelivery,
    );
    // The observer only read the router results.
    assert.deepEqual(results(), before);
  },
);

// An invented project `temrax verify` runs on: the node runner over one passing test file, its
// reports ignored by Git.
const VERIFIED_PROJECT = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs':
    "import test from 'node:test';\ntest('adds', () => {});\ntest('keeps', () => {});\n",
  '.gitignore': '.temrax/\n',
};
const CONTRACT_HEAD = JSON.stringify({
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'EXAMPLE.1',
  scope: 'repository',
  risks: [],
  criteria: [],
  protective: false,
});
const APPROVER = ['--approver-profile', 'example-architect', '--evidence', 'package.json:1'];

interface LiveRun {
  /** The command's line without what differs by run: the run, its records and the result file. */
  readonly line: Record<string, unknown>;
  /** The result's text exactly as `temrax verify run` wrote it. */
  readonly bytes: Buffer;
  readonly file: string;
}

/** `temrax verify approve` and `run` of `repository`'s HEAD against `base` with `host`. */
async function liveRun(
  world: World,
  host: World['host'],
  repository: string,
  base: string,
  approval?: string,
): Promise<LiveRun> {
  const contract = join(world.root, 'contract-head.json');
  writeFileSync(contract, CONTRACT_HEAD);
  const shared = ['--repository', repository, '--base', base, '--contract', contract];
  const lines = () => JSON.parse(world.lines.at(-1)!) as Record<string, any>;
  let digest = approval;
  if (digest === undefined) {
    assert.equal(
      await run(['verify', 'approve', ...shared, '--git', gitPath(), ...APPROVER], host),
      0,
    );
    digest = lines().approval as string;
  }
  await run(['verify', 'run', ...shared, '--git', gitPath(), '--approval', digest], host);
  const { recorded, green, resultFile, ...line } = lines();
  assert.match(String(recorded), /^[0-9a-f]{64}$/u, 'the result was recorded');
  return { line, bytes: readFileSync(resultFile), file: resultFile };
}

/** The result without what differs by run: the run pseudonym, its times and the approval digest. */
function resultFacts(bytes: Buffer): Record<string, unknown> {
  const { run: _run, timing: _timing, plan, ...facts } = parseVerifyResult(bytes.toString('utf8'));
  return { ...facts, plan: { ...plan, approval: '<approval>' } };
}

test(
  'claim 7: a real verify run is equal in every observer state, and its live result passes the observer unchanged',
  helperOptions(),
  async (t) => {
    const world = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: VERIFIED_PROJECT });
    const repository = world.repository;
    const outcomes = join(world.root, 'observer-outcomes.jsonl');
    const context = {
      stream: 'operational' as const,
      observedAt: '2030-01-01T00:00:00.000Z',
      context: {},
    };
    const expected: Record<Exclude<State, 'absent'>, readonly [string, string]> = {
      healthy: ['written', 'collected'],
      'destination-unwritable': ['failed', 'failed'],
      'journal-corrupt': ['written', 'journal_broken'],
      'inbox-failing': ['failed', 'failed'],
      'invalid-record': ['written', 'collected'],
    };
    let reference: { line: Record<string, unknown>; facts: Record<string, unknown> } | null = null;
    for (const state of ['absent', ...ALL_STATES] as const) {
      // The observer state is set up in the repository the run verifies; its variables reach the
      // CLI's environment (and, by the profile, no step).
      const variables = prepare(repository, state, outcomes);
      // Each run has a CLI state of its own, as a first run on a host has.
      const home = join(world.root, `home-${state}`);
      mkdirSync(home);
      createPrivateFolder(join(home, '.temrax'), process.platform, process.env);
      const host = {
        ...world.host,
        home,
        environment: { ...world.host.environment, ...variables },
      };
      const live = await liveRun(world, host, repository, world.base);
      // An observing run: passed, its gate not valid for a decision (`gateValid` null).
      const facts = resultFacts(live.bytes);
      assert.deepEqual(
        [live.line.outcome, live.line.mode, facts.verdict, facts.gateValid, facts.candidate],
        ['passed', 'observing', 'passed', null, world.candidate],
        state,
      );
      reference ??= { line: live.line, facts };
      // Exit, verdict, counts, obligations, plan and the result's facts equal the run without an
      // observer.
      assert.deepEqual(live.line, reference.line, state);
      assert.deepEqual(facts, reference.facts, state);
      if (state === 'absent') continue;
      // The observer reads the live result as the verify-result source and journals it.
      const folder = join(live.file, '..');
      const record = readRecordFile(folder, live.file, 1024 * 1024);
      const lines = readTelemetryRecord(verifyResultSource, record, context);
      for (const destination of DESTINATIONS) {
        const settings = settingsOf(destination);
        const inbox = createInbox({ root: repository, settings });
        const emitted = lines.map((line) => inbox.emit(JSON.parse(line)).status);
        const collected = await collect({
          root: repository,
          settings,
          stream: 'operational',
          destination: destinationOf(repository, destination),
        });
        assert.deepEqual(
          [[...new Set(emitted)].join(','), collected.status],
          expected[state],
          `${state}, ${destination}`,
        );
        if (state === 'healthy') {
          const journal = await readJournal(destinationOf(repository, destination));
          const outcome = journal.entries.find(
            (entry) => entry.event.kind === 'verification_outcome',
          );
          assert.ok(outcome?.event.kind === 'verification_outcome');
          assert.deepEqual(
            [
              outcome.event.payload.status,
              outcome.event.payload.gateValid,
              outcome.event.payload.candidate,
            ],
            ['passed', null, world.candidate],
          );
        }
      }
      // The result file is byte-identical after the observer read it.
      assert.deepEqual(readFileSync(live.file), live.bytes, state);
    }
  },
);

test(
  'claim 7 under the default predicate: live results bound to a delivery, checked only when passed, bound and gate-valid',
  helperOptions(),
  async (t) => {
    // One delivery TOY.1 with an approving router review of its merged head; `temrax verify` runs on
    // that head against the commit before it. What decides the delivery is the live result alone.
    const delivery = async (
      config: unknown,
      results: (project: Observed, world: World) => Promise<Buffer[]>,
    ) => {
      const world = makeWorld(t);
      const project = observed(world, config, VERIFIED_PROJECT);
      const files = await results(project, world);
      const folder = join(world.root, 'verify-results');
      files.forEach((bytes, index) => {
        mkdirSync(join(folder, `run-${index}`), { recursive: true });
        writeFileSync(join(folder, `run-${index}`, 'verify-result.json'), bytes);
      });
      mkdirSync(folder, { recursive: true });
      const argv = [
        'observe',
        '--repository',
        project.repository,
        '--main',
        MAIN,
        '--delivery-pattern',
        PATTERN,
        '--router-results',
        project.runs,
        '--verify-results',
        folder,
        '--expect',
        'verify-result',
      ];
      assert.equal(await run(argv, world.host), EXIT.passed);
      const line = JSON.parse(world.lines.at(-1)!) as Record<string, any>;
      const report = JSON.parse(
        readFileSync(join(project.repository, line.reportJson as string), 'utf8'),
      ) as ObservationReport;
      const toy = report.deliveries.find((entry) => entry.delivery === 'TOY.1')!;
      return {
        state: toy.state,
        reasons: toy.reasons,
        bound: (toy.coverage.sources as Record<string, boolean>)['verify-result'] === true,
        awaiting: line.verifyResultsAwaitingBinding,
        gaps: report.gaps
          .filter((gap) => gap.adapter === 'verify-result')
          .map((gap) => [gap.key, gap.records]),
      };
    };
    const baseOf = (project: Observed) => git(project.worktree, 'rev-parse', 'HEAD~1');
    const verified = (approval?: string) => async (project: Observed, world: World) => {
      const live = await liveRun(world, world.host, project.worktree, baseOf(project), approval);
      assert.equal(parseVerifyResult(live.bytes.toString('utf8')).candidate, project.merged);
      return [live.bytes];
    };

    // Bound and checked: a passed run of the merged head in `required` mode has a valid gate.
    const required = { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } };
    assert.deepEqual(await delivery(required, verified()), {
      state: 'checked',
      reasons: [],
      bound: true,
      awaiting: 0,
      gaps: [],
    });
    // Bound, not counted: the same passed run in `observing` mode carries `gateValid` null.
    assert.deepEqual(await delivery({ schemaVersion: 4 }, verified()), {
      state: 'not_checked',
      reasons: ['verification_not_green'],
      bound: true,
      awaiting: 0,
      gaps: [],
    });
    // Bound, refused: a run under an approval the store does not hold is blocked and recorded.
    assert.deepEqual(await delivery(required, verified('e'.repeat(64))), {
      state: 'not_checked',
      reasons: ['verification_not_green'],
      bound: true,
      awaiting: 0,
      gaps: [],
    });
    // No result, and a live result cut short: missing, and a gap that never counts.
    assert.deepEqual(await delivery(required, async () => []), {
      state: 'not_checked',
      reasons: ['verification_missing'],
      bound: false,
      awaiting: 0,
      gaps: [],
    });
    assert.deepEqual(
      await delivery(required, async (project, world) => {
        const [bytes] = await verified()(project, world);
        return [bytes!.subarray(0, 200)];
      }),
      {
        state: 'not_checked',
        reasons: ['verification_missing'],
        bound: false,
        awaiting: 0,
        gaps: [['source/invalid_record', 1]],
      },
    );
  },
);
