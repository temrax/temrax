import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test, { before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { observationDefaults } from '@temrax/core/observation';
import {
  fileDestination,
  readJournal,
  streamLayout,
  type ObservationReport,
} from '@temrax/observer';
import { attributeUsage, hookWorktree } from '@temrax/telemetry';
import { allBytes } from '../../observer/test/support/world.ts';
import { run } from '../src/cli.ts';
import { git, MAIN, observed, PATTERN, SESSION_CANARY } from './support/observed.ts';
import { makeWorld } from './support/world.ts';

test(
  'the Windows entry point disables current folder lookup even for hooks',
  { skip: process.platform !== 'win32' },
  () => {
    const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
    const check = `
        import { registerHooks } from 'node:module';
        let guarded;
        registerHooks({ resolve(specifier, context, next) {
          if (context.parentURL === ${JSON.stringify(pathToFileURL(main).href)})
            guarded ??= process.env.NoDefaultCurrentDirectoryInExePath === '1';
          return next(specifier, context);
        } });
        process.on('exit', () => {
          if (!guarded || process.env.NoDefaultCurrentDirectoryInExePath !== '1') process.exitCode = 99;
        });
      `;
    for (const args of [['--version'], ['observe', 'hook', '--client', 'claude-code']]) {
      const result = spawnSync(
        process.execPath,
        ['--import', 'data:text/javascript,' + encodeURIComponent(check), main, ...args],
        {
          env: { SystemRoot: process.env.SystemRoot },
          input: '',
          windowsHide: true,
        },
      );
      assert.equal(result.status, 0);
      if (args[0] === 'observe') assert.equal(result.stdout.length + result.stderr.length, 0);
    }
  },
);

const canaries = [
  'example-prompt-canary',
  'example-answer-canary',
  'example-tool-canary',
  'example-path-canary',
  SESSION_CANARY,
];
const input = {
  hook_event_name: 'UserPromptSubmit',
  session_id: SESSION_CANARY,
  turn_id: 'example-turn',
  prompt: canaries[0],
  last_assistant_message: canaries[1],
  tool_result: { output: canaries[2] },
  cwd: '/synthetic/' + canaries[3],
};
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const at = '2030-01-04T00:00:00.000Z';
const args = ['observe', 'hook', '--client'];

let world: ReturnType<typeof makeWorld>;
before((t) => {
  assert.ok('after' in t);
  world = makeWorld(t, { personal: null });
});

function setup() {
  const root = mkdtempSync(join(world.root, 'observations-'));
  const hooks = join(root, '.temrax', 'observation', 'operational', 'hooks');
  const host = { ...world.host, environment: { TEMRAX_OBS_OBSERVATION_ROOT: root } };
  const send = async (message: object | string | Buffer, when = at, client = 'claude-code') => {
    const bytes = Buffer.isBuffer(message)
      ? message
      : Buffer.from(typeof message === 'string' ? message : JSON.stringify(message));
    assert.equal(
      await run([...args, client], {
        ...host,
        stdin: () => Readable.from([bytes]),
        now: () => new Date(when),
      }),
      0,
    );
    assert.deepEqual(world.lines, []);
    assert.deepEqual(world.output, { stdout: '', stderr: '' });
  };
  const privateValuesAbsent = (target = root) => {
    const written = allBytes(target) + JSON.stringify([world.lines, world.output]);
    for (const value of canaries) assert.ok(!written.includes(value));
  };
  return { world, root, hooks, host, send, privateValuesAbsent };
}

test('the background hook publishes one closed marker, and ignores unrelated events and reserved clients', async () => {
  const { root, hooks, host, send, privateValuesAbsent } = setup();
  const folder = join(world.root, canaries[3]!);
  mkdirSync(folder);
  const cwd = folder.replaceAll('\\', '/') + '/.';
  const expected = hookWorktree(host.platform, cwd, realpathSync.native);
  assert.ok(expected);
  for (const client of ['codex', 'antigravity', 'other']) await send(input, at, client);
  await send({ ...input, hook_event_name: 'PostToolUse' });
  assert.deepEqual(readdirSync(root), []);
  await send({ ...input, cwd });
  const files = readdirSync(hooks);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^[0-9a-f-]+\.json$/u);
  assert.deepEqual(JSON.parse(readFileSync(join(hooks, files[0]!), 'utf8')), {
    schemaVersion: 2,
    client: 'claude-code',
    event: 'UserPromptSubmit',
    at,
    session: hash('claude-session\n' + SESSION_CANARY),
    turn: hash(['claude-turn', SESSION_CANARY, 'example-turn'].join('\n')),
    agent: null,
    worktree: expected,
    clientVersion: null,
  });
  privateValuesAbsent();
});

test('the CLI writes without a temporary directory and releases a stalled pipe', async () => {
  const { world, root, hooks, privateValuesAbsent } = setup();
  const missing = join(world.root, 'missing');
  const env = {
    HOME: world.home,
    TMPDIR: missing,
    TEMP: missing,
    TMP: missing,
    TEMRAX_OBS_OBSERVATION_ROOT: root,
  };
  const command = [
    fileURLToPath(new URL('../src/main.ts', import.meta.url)),
    ...args,
    'claude-code',
  ];
  // The hook leaves the client alone after less than two seconds, its own start included. A busy
  // computer needs longer for one start, and this case is not about speed.
  for (let call = 0; call < 5 && !existsSync(hooks); call += 1) {
    const completed = spawnSync(process.execPath, command, {
      env,
      cwd: world.root,
      input: JSON.stringify(input),
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.deepEqual([completed.status, completed.stdout, completed.stderr], [0, '', '']);
  }
  const files = readdirSync(hooks);
  assert.equal(files.length, 1);
  assert.equal(
    JSON.parse(readFileSync(join(hooks, files[0]!), 'utf8')).event,
    input.hook_event_name,
  );
  const child = spawn(process.execPath, command, { env, cwd: world.root, timeout: 5000 });
  let outputBytes = 0;
  const count = (chunk: Buffer) => {
    outputBytes += chunk.length;
  };
  child.stdout.on('data', count);
  child.stderr.on('data', count);
  const closed = once(child, 'close');
  child.stdin.write(JSON.stringify(input));
  assert.deepEqual(await closed, [0, null]);
  assert.equal(outputBytes, 0);
  assert.deepEqual(readdirSync(hooks), files);
  privateValuesAbsent();
});

test('an absent, relative, linked or non-directory root never opens stdin or falls back to the repository', async () => {
  const { world, root, host } = setup();
  const link = join(world.root, 'alias');
  symlinkSync(root, link, 'junction');
  const file = world.file('ordinary-file', 'ordinary');
  const missing = join(world.root, 'missing');
  const linked = join(world.root, 'hook-linked');
  git(world.repository, null, 'worktree', 'add', '-q', '--detach', linked, 'HEAD');
  const below = join(linked, 'store');
  mkdirSync(below);
  const beforeLinked = world.listing(linked);
  const before = world.listing(world.repository);
  let reads = 0;
  for (const value of [
    world.repository,
    below,
    undefined,
    '',
    'relative',
    missing,
    file,
    link,
    link + '/',
    root + '\0bad',
  ]) {
    const environment = {
      TEMRAX_OBS_REPOSITORY: world.repository,
      TEMRAX_OBS_OBSERVATION_ROOT: value,
    };
    assert.equal(
      await run([...args, 'claude-code'], {
        ...host,
        environment,
        stdin: () => {
          reads++;
          return Readable.from([]);
        },
      }),
      0,
    );
  }
  assert.equal(reads, 0);
  assert.deepEqual(readdirSync(root), []);
  assert.ok(!readdirSync(world.root).includes('missing'));
  assert.deepEqual(world.listing(world.repository), before);
  assert.deepEqual(world.listing(linked), beforeLinked);
  assert.deepEqual(world.lines, []);
  assert.deepEqual(world.output, { stdout: '', stderr: '' });
});

test('malformed, truncated, oversized and stalled input leave no file', async () => {
  const { root, send, host } = setup();
  for (const value of [
    '{',
    'null',
    JSON.stringify(input).slice(0, -1),
    Buffer.from([0xff]),
    {},
    { ...input, session_id: null },
    { ...input, prompt: 'a'.repeat(1024 * 1024) },
    JSON.stringify(input).replace('{', '{"session_id":"other",'),
  ])
    await send(value);
  const pipe = new PassThrough();
  pipe.write(JSON.stringify(input));
  assert.equal(await run([...args, 'claude-code'], { ...host, stdin: () => pipe }), 0);
  assert.ok(pipe.destroyed);
  assert.deepEqual(readdirSync(root), []);
});

test('a blocked or linked staging folder leaves neither a partial marker nor a diagnostic', async () => {
  const { root, hooks, send, privateValuesAbsent } = setup();
  const stream = join(root, '.temrax', 'observation', 'operational');
  mkdirSync(stream, { recursive: true });
  writeFileSync(hooks, 'blocked');
  const before = allBytes(root);
  const started = performance.now();
  await send(input);
  assert.ok(performance.now() - started < 2000);
  assert.equal(allBytes(root), before);
  const linked = setup();
  mkdirSync(join(linked.hooks, '..'), { recursive: true });
  symlinkSync(root, linked.hooks, 'junction');
  await linked.send(input);
  assert.equal(allBytes(root), before);
  privateValuesAbsent();
});

// Keep the worktrees registered once. Two refs expose the history immediately
// before and after the second landing. Each test writes to its own observation root.
const firstLanding = 'refs/heads/first-landing';
// The synthetic session works at `at`, so both deliveries land after it.
const landings = ['2030-01-04T01:00:00Z', '2030-01-04T02:00:00Z'] as const;
function projectHistory() {
  const config = { schemaVersion: 2, observation: { predicate: 'merged-router-approval' } };
  const { repository, worktree } = observed(world, config, {}, false, landings[0]);
  // The recorded responses occur during the synthetic session, after both Git worktrees exist.
  const projects = join(world.home, '.claude', 'projects');
  const transcript = join(
    projects,
    worktree.replace(/[^A-Za-z0-9]/gu, '-'),
    SESSION_CANARY + '.jsonl',
  );
  writeFileSync(
    transcript,
    readFileSync(transcript, 'utf8').replaceAll('2030-01-02T03:', '2030-01-04T00:'),
  );
  const second = join(world.root, 'wt-toy-two');
  git(repository, at, 'branch', 'first-landing', 'main');
  git(repository, landings[1], 'merge', '--squash', '--quiet', 'toy/two');
  const landing = ['--quiet', '--no-gpg-sign', '-m', 'TOY.2 Second delivery (#12)'];
  git(repository, landings[1], 'commit', ...landing);
  return { repository, worktree, second };
}

let history: ReturnType<typeof projectHistory> | undefined;
function projectWithHooks() {
  const { host, root, hooks, privateValuesAbsent } = setup();
  const { repository, worktree, second } = (history ??= projectHistory());
  let main = firstLanding;
  const hostAt = (target: string) => ({
    ...host,
    environment: { TEMRAX_OBS_OBSERVATION_ROOT: target },
  });
  const collect = async (target = root) => {
    assert.equal(
      await run(
        ['observe', '--repository', repository, '--main', main, '--delivery-pattern', PATTERN],
        hostAt(target),
      ),
      0,
    );
    privateValuesAbsent(target);
    const result = JSON.parse(world.lines.pop()!);
    const report: ObservationReport = JSON.parse(
      readFileSync(join(target, result.reportJson), 'utf8'),
    );
    const destination = fileDestination(streamLayout(target, observationDefaults, 'operational'));
    const { entries, invalid, outOfChain } = await readJournal(destination);
    assert.deepEqual([invalid, outOfChain], [0, 0]);
    const marker = entries.find(({ event }) => event.schemaVersion === 3);
    const windows = entries
      .map(({ event }) => event)
      .filter(
        (event) =>
          event.kind === 'time_span' &&
          event.source.adapter === 'git-work-window' &&
          event.context.session === marker?.event.context.session,
      );
    const lines = await Array.fromAsync(destination.lines());
    return { windows, lines, entries, report, appended: result.appended };
  };
  const mark = async (
    seconds: number,
    cwd: string,
    event: string,
    version?: string,
    target = root,
  ) => {
    const when = new Date(Date.parse(at) + seconds * 1000);
    const message = { ...input, cwd, hook_event_name: event, version };
    assert.equal(
      await run([...args, 'claude-code'], {
        ...hostAt(target),
        now: () => when,
        stdin: () => Readable.from([Buffer.from(JSON.stringify(message))]),
      }),
      0,
    );
  };
  const land = () => {
    main = MAIN;
  };
  return { world, worktree, second, hooks, collect, mark, land };
}

test('one worktree gives one window, and replay after staged input is gone is byte stable', async () => {
  const { worktree, mark, collect, hooks } = projectWithHooks();
  await mark(0, worktree, 'SessionStart');
  await mark(1, worktree, 'UserPromptSubmit');
  await mark(5, worktree, 'Stop');
  await mark(8, worktree, 'SessionEnd');
  const first = await collect();
  assert.deepEqual(
    first.windows.map((event) => event.context.delivery),
    ['TOY.1', 'TOY.1'],
  );
  // Four seconds between the hooks, and nine in the file of the Codex session beside it.
  assert.equal(first.report.deliveries[0]!.time.secondsByPhase.turn, 4 + 9);
  assert.deepEqual(readdirSync(hooks), []);
  assert.deepEqual((await collect()).lines, first.lines);
  for (const version of ['7.5.2', '8.3.1']) {
    await mark(1, worktree, 'UserPromptSubmit', version);
    const replay = await collect();
    assert.equal(replay.appended, 0);
    assert.deepEqual(replay.lines, first.lines);
    assert.deepEqual(replay.report.deliveries, first.report.deliveries);
  }
});

test('a late marker leaves the file end and hook visit intact and discloses one gap', async () => {
  const { world, worktree, mark, collect } = projectWithHooks();
  const batch = join(world.root, 'together');
  mkdirSync(batch);
  // Identical publication order and Git history. Only the collection boundary differs.
  await mark(16, worktree, 'Stop', undefined, batch);
  await mark(15, worktree, 'UserPromptSubmit', undefined, batch);
  const together = await collect(batch);
  await mark(16, worktree, 'Stop');
  const before = await collect();
  await mark(15, worktree, 'UserPromptSubmit');
  const after = await collect();

  const edges = (result: typeof before) =>
    result.windows.map(({ eventId, occurredAt }) => [eventId, occurredAt]);
  assert.equal(before.windows.length, 3);
  assert.deepEqual(
    before.windows.slice(1).map((edge) => edge.occurredAt),
    ['2030-01-04T00:00:16.000Z', '2030-01-04T00:00:16.000Z'],
  );
  assert.deepEqual(after.windows, before.windows);
  assert.deepEqual(edges(after), edges(together));
  assert.equal(after.report.run?.olderReadingKept, 0);
  assert.equal(after.appended, 1);
  const gap = after.entries.at(-1)!.event;
  assert.equal(gap.kind, 'gap');
  assert.equal(gap.source.adapter, 'late-marker');
  assert.deepEqual(gap.payload, { dimension: 'time', reason: 'missing_time', records: 1 });
  const earlier = together.entries.find(
    ({ event }) => event.schemaVersion === 3 && event.payload.edge === 'start',
  )!.event;
  assert.equal(gap.eventId, hash('late-marker\n' + earlier.eventId));
  assert.deepEqual(
    after.report.gaps.filter((item) => item.adapter === 'late-marker'),
    [{ id: 'source_gap', adapter: 'late-marker', key: 'time/missing_time', records: 1 }],
  );
  assert.ok(!together.report.gaps.some((item) => item.adapter === 'late-marker'));
  await mark(15, worktree, 'UserPromptSubmit', '7.5.2');
  assert.deepEqual((await collect()).lines, after.lines);

  await mark(20, worktree, 'SessionEnd');
  const closed = await collect();
  assert.equal(closed.windows.length, 4);
  // The rollout's window has no end in the journal. It counts up to the landing.
  const rollout = closed.entries.find(
    ({ event }) =>
      event.source.adapter === 'git-work-window' &&
      event.context.session !== closed.windows[0]!.context.session,
  )!.event;
  const [first, , , last] = closed.windows.map((edge) => Date.parse(edge.occurredAt!));
  assert.equal(
    closed.report.deliveries[0]!.time.secondsByPhase.delivery,
    (last! - first! + Date.parse(landings[0]) - Date.parse(rollout.occurredAt!)) / 1000,
  );
});

test('two worktrees bind to separate deliveries, including a late merge and a revisit', async () => {
  const { worktree, second, mark, collect, land } = projectWithHooks();
  await mark(10, second, 'Stop');
  await mark(0, worktree, 'UserPromptSubmit');
  await mark(10, second, 'Stop');
  const early = await collect();
  assert.equal(early.windows.length, 2);
  land();
  const two = await collect();
  assert.deepEqual(
    two.windows.map((event) => event.context.delivery),
    ['TOY.1', 'TOY.1', 'TOY.2'],
  );
  await mark(20, worktree, 'UserPromptSubmit');
  await mark(30, worktree, 'Stop');
  await mark(31, worktree, 'SessionEnd');
  const three = await collect();
  assert.equal(three.windows.length, 6);
  const usage = new Set(
    three.entries
      .filter(({ event }) => event.kind === 'usage' && event.source.adapter === 'claude-transcript')
      .map(({ event }) => event.eventId),
  );
  assert.deepEqual(
    attributeUsage(three.lines)
      .attributed.filter((item) => usage.has(item.eventId))
      .map((item) => item.unit.delivery),
    ['TOY.1', 'TOY.1'],
  );
  const starts = three.windows.filter(
    (event) => event.kind === 'time_span' && event.payload.edge === 'start',
  );
  assert.deepEqual(
    starts.map((event) => event.context.delivery),
    ['TOY.1', 'TOY.2', 'TOY.1'],
  );
  assert.equal(new Set(starts.map((event) => event.eventId)).size, 3);
  assert.equal(three.report.deliveries[0]!.time.secondsByPhase.turn, 20 + 9);
  assert.equal(three.report.deliveries[1]!.time.waitSecondsByReason.owner, 10);
  assert.deepEqual((await collect()).lines, three.lines);
});

test('usage at a switch belongs to the new worktree, an unmatched child folder closes it', async () => {
  const { worktree, second, mark, collect, land } = projectWithHooks();
  land();
  const child = join(second, 'nested');
  mkdirSync(child);
  await mark(0, worktree, 'SessionStart');
  await mark(10, second, 'UserPromptSubmit');
  await mark(20, child, 'Stop');
  const { windows, entries, lines } = await collect();
  assert.equal(windows.length, 4);
  const session = windows[0]!.context.session;
  const usage = entries
    .map((entry) => entry.event)
    .find((event) => event.kind === 'usage' && event.context.session === session)!;
  assert.ok(usage);
  const probes = [9, 10, 20].map((second, index) =>
    JSON.stringify({
      ...entries[0],
      schemaVersion: usage.schemaVersion,
      event: {
        ...usage,
        eventId: hash('usage-' + index),
        occurredAt: new Date(Date.parse(at) + second * 1000).toISOString(),
      },
    }),
  );
  const outcome = attributeUsage([...lines, ...probes]);
  assert.deepEqual(
    outcome.attributed.slice(-2).map((item) => item.unit.delivery),
    ['TOY.1', 'TOY.2'],
  );
  assert.ok(outcome.unattributed.includes(hash('usage-2')));
});

test('contradictory markers at one instant cannot leave a previously open window in effect', async () => {
  const { worktree, second, mark, collect, land } = projectWithHooks();
  land();
  await mark(0, worktree, 'SessionStart');
  await collect();
  await mark(0, second, 'UserPromptSubmit');
  const result = await collect();
  assert.deepEqual(
    result.windows.map((edge) => edge.occurredAt),
    [at, at],
  );
  assert.deepEqual((await collect()).lines, result.lines);
});
