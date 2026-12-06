// `temrax verify` around a green record and the marker store, end to end on an invented project:
// the recheck without execution (REQ-VERIFY-009), the aggregate run of exactly the assigned window
// with the marker moved only by its own green run (REQ-VERIFY-014, REQ-VERIFY-015 single-user
// part), the marker's status and the operator's release, each option allow-list with its case
// pairs. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { canonicalJson, gitMarkerStore, readMarker, startAggregate } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { gitPath, makeWorld, type World } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

const passing =
  "import test from 'node:test';\ntest('adds', () => {});\ntest('keeps', () => {});\n";
const failing = "import test from 'node:test';\ntest('breaks', () => { throw new Error('x'); });\n";
const project = (body: string) => ({
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs': body,
  '.gitignore': '.temrax/\n',
});
const CONTRACT = {
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'EXAMPLE.1',
  scope: 'repository',
  risks: [],
  criteria: [],
  protective: false,
};
const APPROVE = ['--approver-profile', 'example-architect', '--evidence', 'package.json:1'];
const MARKER_REF = 'refs/temrax/marker';

interface MarkerWorld extends World {
  readonly state: string;
  line(): Record<string, any>;
  shared(base?: string): string[];
  location(base?: string): string[];
  git(args: string[]): string;
  /** Every file and folder below the verify state's journal and job folders. */
  activity(): string[];
}

function markerWorld(t: TestContext, body = passing): MarkerWorld {
  const world = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: project(body) });
  const contract = world.file('contract.json', JSON.stringify(CONTRACT));
  const state = join(world.home, '.temrax', 'state', 'verify');
  const git = (args: string[]) =>
    execFileSync(
      gitPath(),
      [
        '-C',
        world.repository,
        '-c',
        'user.name=Example Author',
        '-c',
        'user.email=author@example.invalid',
        ...args,
      ],
      {
        encoding: 'utf8',
        // The world's repository is read without the host's Git configuration.
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        },
      },
    ).trim();
  return {
    ...world,
    state,
    git,
    line: () => JSON.parse(world.lines.at(-1)!),
    shared: (base = world.base) => [
      '--repository',
      world.repository,
      '--base',
      base,
      '--contract',
      contract,
      '--git',
      gitPath(),
    ],
    location: (base = world.base) => [
      '--repository',
      world.repository,
      '--base',
      base,
      '--git',
      gitPath(),
    ],
    activity: () =>
      ['journal', 'jobs']
        .map((folder) => join(state, folder))
        .filter((folder) => existsSync(folder))
        .flatMap((folder) => readdirSync(folder, { recursive: true }).map(String))
        .sort(),
  };
}

async function approve(world: MarkerWorld, base = world.base): Promise<string> {
  assert.equal(await run(['verify', 'approve', ...world.shared(base), ...APPROVE], world.host), 0);
  return world.line().approval;
}

async function greenRun(world: MarkerWorld): Promise<string> {
  const approval = await approve(world);
  const line = ['verify', 'run', ...world.shared(), '--approval', approval];
  assert.equal(await run(line, world.host), EXIT.passed);
  const ran = world.line();
  assert.equal(ran.outcome, 'passed');
  return ran.green;
}

const marker = (world: MarkerWorld) =>
  readMarker(
    gitMarkerStore({ repository: world.repository, git: gitPath(), ref: MARKER_REF }),
  ).then((stored) => stored.marker);

test(
  'each marker operation takes its own options; each invalid line has a valid twin',
  helperOptions(),
  async (t) => {
    const world = markerWorld(t);
    const green = 'a'.repeat(64);
    const recheckLine = ['verify', 'recheck', ...world.location(), '--green', green];
    const releaseLine = [
      'verify',
      'aggregate-release',
      ...world.location(),
      '--run',
      'b'.repeat(32),
    ];
    const aggregateLine = [
      'verify',
      'aggregate',
      ...world.shared(),
      '--approval',
      'c'.repeat(64),
      '--assign-candidate',
      world.candidate,
    ];
    const without = (line: readonly string[], name: string) => {
      const copy = [...line];
      copy.splice(copy.indexOf(name), 2);
      return copy;
    };
    const swap = (line: readonly string[], name: string, value: string) => {
      const copy = [...line];
      copy[copy.indexOf(name) + 1] = value;
      return copy;
    };
    const refused: [readonly string[], string][] = [
      [without(recheckLine, '--green'), 'missing_option'],
      [swap(recheckLine, '--green', green.slice(1)), 'invalid_option'],
      [swap(recheckLine, '--green', green.toUpperCase()), 'invalid_option'],
      [swap(recheckLine, '--base', 'HEAD'), 'invalid_option'],
      [without(recheckLine, '--base'), 'missing_option'],
      [without(recheckLine, '--repository'), 'missing_option'],
      // A recheck takes no approval, contract or tool: it runs nothing.
      [[...recheckLine, '--approval', 'c'.repeat(64)], 'invalid_option'],
      [[...recheckLine, '--contract', world.root], 'invalid_option'],
      [[...recheckLine, '--node', process.execPath], 'invalid_option'],
      [[...recheckLine, '--green', green], 'invalid_option'],
      [['verify', 'aggregate-status', ...world.location(), '--green', green], 'invalid_option'],
      [['verify', 'aggregate-status', ...world.location(), 'positional'], 'invalid_option'],
      [without(releaseLine, '--run'), 'missing_option'],
      [swap(releaseLine, '--run', 'b'.repeat(31)), 'invalid_option'],
      [swap(releaseLine, '--run', 'B'.repeat(32)), 'invalid_option'],
      [without(aggregateLine, '--assign-candidate'), 'missing_option'],
      [without(aggregateLine, '--approval'), 'missing_option'],
      [swap(aggregateLine, '--assign-candidate', world.candidate.slice(0, 12)), 'invalid_option'],
      [swap(aggregateLine, '--assign-candidate', 'HEAD'), 'invalid_option'],
      // `run` takes no assignment; `aggregate` no approver.
      [
        [
          'verify',
          'run',
          ...world.shared(),
          '--approval',
          'c'.repeat(64),
          '--assign-candidate',
          world.candidate,
        ],
        'invalid_option',
      ],
      [[...aggregateLine, ...APPROVE], 'invalid_option'],
    ];
    for (const [line, code] of refused) {
      assert.equal(await run(line, world.host), EXIT.refused, line.join(' '));
      assert.equal(world.line().refusal, code, line.join(' '));
    }
    assert.equal(existsSync(world.state), false, 'nothing is written before the line is accepted');
    // The valid twins are read: a recheck of a digest no store holds is stale, the status of a store
    // without a marker is empty, a release of a run that is not running frees nothing.
    assert.equal(await run(recheckLine, world.host), EXIT.domainBlocked);
    assert.deepEqual([world.line().outcome, world.line().reason], ['stale', 'green_missing']);
    assert.equal(await run(['verify', 'aggregate-status', ...world.location()], world.host), 0);
    assert.deepEqual(
      [world.line().since, world.line().merges, world.line().recommended, world.line().running],
      [null, null, false, null],
    );
    assert.equal(await run(releaseLine, world.host), EXIT.domainBlocked);
    assert.equal(world.line().outcome, 'not_running');
  },
);

test(
  'recheck: the green record holds for its own head and nothing runs; a moved base with test impact is stale',
  helperOptions(),
  async (t) => {
    const world = markerWorld(t);
    const green = await greenRun(world);
    const before = world.activity();
    const recheck = (base: string) =>
      run(['verify', 'recheck', ...world.location(base), '--green', green], world.host);

    assert.equal(await recheck(world.base), EXIT.passed);
    assert.deepEqual(
      [world.line().outcome, world.line().head, world.line().moved],
      ['holds', world.candidate, []],
    );
    // Zero steps started: no journal run, no listing and no step job beside the green run's.
    const withoutAdapter = (entries: string[]) =>
      entries.filter((entry) => !entry.startsWith('adapter'));
    assert.deepEqual(withoutAdapter(world.activity()), withoutAdapter(before));

    // The base moves by a document; the merge of the green head onto it has a test impact at tier 1.
    world.git(['checkout', '--quiet', '--detach', world.base]);
    writeFileSync(join(world.repository, 'notes.md'), 'invented notes\n');
    world.git(['add', 'notes.md']);
    world.git(['commit', '--quiet', '--message', 'invented move']);
    const moved = world.git(['rev-parse', 'HEAD']);
    world.git(['checkout', '--quiet', '--detach', world.candidate]);
    world.git(['merge', '--quiet', '--no-ff', '--message', 'invented merge', moved]);
    const merge = world.git(['rev-parse', 'HEAD']);
    assert.equal(await recheck(moved), EXIT.domainBlocked);
    assert.deepEqual([world.line().outcome, world.line().reason], ['stale', 'test_impact']);
    assert.deepEqual(withoutAdapter(world.activity()), withoutAdapter(before));
    // The same merge against the old base is no merge of the head onto it.
    assert.equal(await recheck(world.base), EXIT.domainBlocked);
    assert.equal(world.line().reason, 'head_not_merged');

    // A commit on top of the green head was never verified; an unclean checkout is not its tree.
    world.git(['checkout', '--quiet', '--detach', world.candidate]);
    world.git(['commit', '--quiet', '--allow-empty', '--message', 'invented empty']);
    assert.equal(await recheck(world.base), EXIT.domainBlocked);
    assert.equal(world.line().reason, 'head_not_merged');
    world.git(['checkout', '--quiet', '--detach', world.candidate]);
    writeFileSync(join(world.repository, 'stray.txt'), 'invented\n');
    assert.equal(await recheck(world.base), EXIT.domainBlocked);
    assert.equal(world.line().reason, 'dirty_tree');
    assert.notEqual(merge, world.candidate);
  },
);

test(
  'aggregate: only the assigned window starts; its green run moves the marker; the next window starts there',
  helperOptions(),
  async (t) => {
    const world = markerWorld(t);
    const approval = await approve(world);
    const aggregate = (assigned: string, base = world.base, digest = approval) =>
      run(
        [
          'verify',
          'aggregate',
          ...world.shared(base),
          '--approval',
          digest,
          '--assign-candidate',
          assigned,
        ],
        world.host,
      );
    // The owner assigned another candidate: nothing starts, nothing runs, the marker is untouched.
    assert.equal(await aggregate(world.base), EXIT.domainBlocked);
    assert.deepEqual(
      [world.line().stage, world.line().reason, world.line().counts],
      ['aggregate', 'assignment_mismatch', undefined],
    );
    assert.equal(await marker(world), null);
    const journals = readdirSync(join(world.state, 'journal'));
    assert.ok(
      journals.every((folder) => readdirSync(join(world.state, 'journal', folder)).length === 0),
      'no run was journalled',
    );

    // The assigned window: one green run of base..HEAD moves the marker to HEAD.
    assert.equal(await aggregate(world.candidate), EXIT.passed);
    const ran = world.line();
    assert.deepEqual([ran.outcome, ran.mode, ran.counts.passed], ['passed', 'observing', 1]);
    assert.deepEqual(ran.aggregate, {
      since: world.base,
      candidate: world.candidate,
      merges: 1,
      end: { outcome: 'advanced', lastGreen: world.candidate },
    });
    const moved = await marker(world);
    assert.deepEqual([moved?.lastGreen, moved?.running], [world.candidate, null]);
    assert.equal(await run(['verify', 'aggregate-status', ...world.location()], world.host), 0);
    assert.deepEqual(
      [world.line().since, world.line().merges, world.line().revision],
      [world.candidate, [], 2],
    );
    // The window starts at the marker now: the old start is refused before anything runs.
    assert.equal(await aggregate(world.candidate), EXIT.domainBlocked);
    assert.equal(world.line().reason, 'assignment_mismatch');
    assert.equal((await marker(world))?.revision, 2);
  },
);

test(
  'aggregate: a running marker blocks a second start until the operator releases it; a red run keeps the marker',
  helperOptions(),
  async (t) => {
    const world = markerWorld(t, failing);
    const approval = await approve(world);
    const line = [
      'verify',
      'aggregate',
      ...world.shared(),
      '--approval',
      approval,
      '--assign-candidate',
      world.candidate,
    ];
    // Another clone's run holds the marker.
    const markers = gitMarkerStore({
      repository: world.repository,
      git: gitPath(),
      ref: MARKER_REF,
    });
    const other = 'd4'.repeat(16);
    const started = await startAggregate({
      repository: { repository: world.repository, git: gitPath() },
      markers,
      candidate: world.candidate,
      assignment: { candidate: world.candidate, since: world.base },
      run: other,
      holder: { pid: 4242, created: '1' + '0'.repeat(17) },
      host: 'e'.repeat(64),
    });
    assert.equal(started.outcome, 'started');
    assert.equal(await run(line, world.host), EXIT.domainBlocked);
    assert.deepEqual([world.line().stage, world.line().reason], ['aggregate', 'aggregate_running']);
    assert.equal(world.line().counts, undefined, 'nothing ran');
    // Status names the running run; only the operator's release by that run frees it.
    assert.equal(await run(['verify', 'aggregate-status', ...world.location()], world.host), 0);
    assert.equal(world.line().running.run, other);
    const release = (id: string) =>
      run(['verify', 'aggregate-release', ...world.location(), '--run', id], world.host);
    assert.equal(await release('f5'.repeat(16)), EXIT.domainBlocked);
    assert.equal(world.line().outcome, 'not_running');
    assert.equal(await release(other), EXIT.passed);
    assert.equal(world.line().outcome, 'released');
    assert.deepEqual(
      [(await marker(world))?.running, (await marker(world))?.lastGreen],
      [null, null],
    );

    // A red run of the window ends its own marker and keeps the last green commit.
    assert.equal(await run(line, world.host), EXIT.domainBlocked);
    const ran = world.line();
    assert.deepEqual([ran.outcome, ran.blocks], ['failed', false]);
    assert.deepEqual(ran.aggregate.end, { outcome: 'kept', reason: 'not_green' });
    const kept = await marker(world);
    assert.deepEqual([kept?.lastGreen, kept?.running], [null, null]);
  },
);

test(
  'aggregate: a refused start runs no listing of the candidate; the accepted twin does, and frees its marker',
  helperOptions(),
  async (t) => {
    // A Python project: its runner lists its cases, and a listing imports the project's tests. The
    // given Python is the Node executable, so a listing that runs ends with an error; every listing
    // the CLI starts is counted.
    const world = makeWorld(t, {
      config: { schemaVersion: 4, evidence: { stack: { adapter: 'python' } } },
      candidateFiles: {
        'test_example.py': 'def test_example():\n    pass\n',
        '.gitignore': '.temrax/\n',
      },
    });
    const contract = world.file('contract.json', JSON.stringify(CONTRACT));
    const listings: string[][] = [];
    const host = {
      ...world.host,
      execution: (slot: string) => {
        const inner = world.host.execution(slot);
        return slot.endsWith('listing')
          ? (command: Parameters<typeof inner>[0]) => {
              listings.push([...command.args]);
              return inner(command);
            }
          : inner;
      },
    };
    const line = (assigned: string) => [
      'verify',
      'aggregate',
      '--repository',
      world.repository,
      '--base',
      world.base,
      '--contract',
      contract,
      '--git',
      gitPath(),
      '--python',
      process.execPath,
      '--approval',
      'e'.repeat(64),
      '--assign-candidate',
      assigned,
    ];
    const last = () => JSON.parse(world.lines.at(-1)!);
    // Another candidate assigned: refused, no listing ran.
    assert.equal(await run(line(world.base), host), EXIT.domainBlocked);
    assert.deepEqual([last().stage, last().reason], ['aggregate', 'assignment_mismatch']);
    assert.equal(listings.length, 0);
    // Another run holds the marker: refused, no listing ran.
    const markers = gitMarkerStore({
      repository: world.repository,
      git: gitPath(),
      ref: MARKER_REF,
    });
    const other = 'a7'.repeat(16);
    const held = await startAggregate({
      repository: { repository: world.repository, git: gitPath() },
      markers,
      candidate: world.candidate,
      assignment: { candidate: world.candidate, since: world.base },
      run: other,
      holder: { pid: 4242, created: '1' + '0'.repeat(17) },
      host: 'e'.repeat(64),
    });
    assert.equal(held.outcome, 'started');
    assert.equal(await run(line(world.candidate), host), EXIT.domainBlocked);
    assert.deepEqual([last().stage, last().reason], ['aggregate', 'aggregate_running']);
    assert.equal(listings.length, 0);
    // The twin: released, assigned, started; the listing runs inside the window, fails, and the run
    // blocks without an inventory; its own marker is freed and the last green commit stays.
    assert.equal(
      await run(
        [
          'verify',
          'aggregate-release',
          '--repository',
          world.repository,
          '--base',
          world.base,
          '--git',
          gitPath(),
          '--run',
          other,
        ],
        host,
      ),
      EXIT.passed,
    );
    assert.equal(await run(line(world.candidate), host), EXIT.domainBlocked);
    assert.ok(listings.length > 0, 'the accepted start ran the listing');
    assert.deepEqual(
      [last().outcome, last().aggregate.end],
      ['blocked', { outcome: 'kept', reason: 'not_green' }],
    );
    const stored = (await readMarker(markers)).marker;
    assert.deepEqual([stored?.running, stored?.lastGreen], [null, null]);
  },
);

test(
  'aggregate: a failure anywhere after the start ends the command with its own marker freed',
  helperOptions(),
  async (t) => {
    // The listing's execution fails as a host failure would (no result at all): the command ends
    // with a failure, and the marker it started is not left running.
    const world = makeWorld(t, {
      config: { schemaVersion: 4, evidence: { stack: { adapter: 'python' } } },
      candidateFiles: {
        'test_example.py': 'def test_example():\n    pass\n',
        '.gitignore': '.temrax/\n',
      },
    });
    const contract = world.file('contract.json', JSON.stringify(CONTRACT));
    const host = {
      ...world.host,
      execution: (slot: string) =>
        slot.endsWith('listing')
          ? async () => {
              throw new Error('invented host failure');
            }
          : world.host.execution(slot),
    };
    const line = [
      'verify',
      'aggregate',
      '--repository',
      world.repository,
      '--base',
      world.base,
      '--contract',
      contract,
      '--git',
      gitPath(),
      '--python',
      process.execPath,
      '--approval',
      'e'.repeat(64),
      '--assign-candidate',
      world.candidate,
    ];
    assert.equal(await run(line, host), EXIT.failed);
    const markers = gitMarkerStore({
      repository: world.repository,
      git: gitPath(),
      ref: MARKER_REF,
    });
    const stored = (await readMarker(markers)).marker;
    // Started (revision 1) and freed (revision 2); the last green commit stays.
    assert.deepEqual([stored?.revision, stored?.running, stored?.lastGreen], [2, null, null]);
  },
);

test(
  'aggregate: a marker whose revision leaves no room for start and finish starts nothing; its twin starts and finishes',
  helperOptions(),
  async (t) => {
    const seeded = async (world: MarkerWorld, revision: number) => {
      const markers = gitMarkerStore({
        repository: world.repository,
        git: gitPath(),
        ref: MARKER_REF,
      });
      const text = canonicalJson({
        schemaVersion: 1,
        kind: 'marker',
        revision,
        lastGreen: null,
        running: null,
        updatedAt: '2030-01-01T00:00:00.000Z',
      });
      assert.equal(await markers.compareAndSet(null, text), true);
    };
    const aggregate = async (world: MarkerWorld) => {
      const approval = await approve(world);
      return run(
        [
          'verify',
          'aggregate',
          ...world.shared(),
          '--approval',
          approval,
          '--assign-candidate',
          world.candidate,
        ],
        world.host,
      );
    };
    // Start would write the last safe revision, its finish one past it: nothing starts or runs.
    const full = markerWorld(t);
    await seeded(full, Number.MAX_SAFE_INTEGER - 1);
    assert.equal(await aggregate(full), EXIT.domainBlocked);
    assert.deepEqual(
      [full.line().stage, full.line().reason, full.line().counts],
      ['aggregate', 'marker_exhausted', undefined],
    );
    const kept = await marker(full);
    assert.deepEqual([kept?.revision, kept?.running], [Number.MAX_SAFE_INTEGER - 1, null]);
    // One revision lower, start and finish fit: the green run moves the marker to the last safe one.
    const room = markerWorld(t);
    await seeded(room, Number.MAX_SAFE_INTEGER - 2);
    assert.equal(await aggregate(room), EXIT.passed);
    assert.deepEqual(room.line().aggregate.end, { outcome: 'advanced', lastGreen: room.candidate });
    const moved = await marker(room);
    assert.deepEqual(
      [moved?.revision, moved?.running, moved?.lastGreen],
      [Number.MAX_SAFE_INTEGER, null, room.candidate],
    );
  },
);
