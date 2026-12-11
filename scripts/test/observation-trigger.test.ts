// The observation trigger of the starter and the launcher (REQ-OBS-016, REQ-OBS-019, claim 7) and
// the posting of the delivery's measurement line. The counter-test's oracle is written from the
// requirement alone: the tool's result is its own, whatever the observer does; a delivery's line is
// posted at most once; nothing is posted with the switch off.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { measurementLine } from '../../packages/observer/src/index.ts';
import {
  afterResult,
  afterSubmit,
  hostTriggerSeams,
  isMeasurementBody,
  LINE_IDENTIFIERS,
  marksFolder,
  recordSubmitted,
  reportFile,
  MEASUREMENT_MARKER,
  observationHost,
  postLandedLines,
  stalenessLine,
  type LandedDelivery,
  type PostSeams,
  type TriggerSeams,
} from '../pinned-review.ts';

const STARTER = fileURLToPath(new URL('../pinned-review.ts', import.meta.url));
const LAUNCHER = fileURLToPath(new URL('../pinned-gate.ts', import.meta.url));

function folder(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'temrax-trigger-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function repository(
  t: TestContext,
  config: unknown = { observation: { namespace: 'observation' } },
) {
  const root = folder(t);
  const repo = join(root, 'repository');
  mkdirSync(repo);
  writeFileSync(join(repo, 'temrax.config.json'), JSON.stringify(config));
  return { root, repo };
}

// --- claim 7: the counter-test ---------------------------------------------------------------

// The oracle, from the requirement: the result a tool returns is the one it computed. It never
// reads the trigger's code.
const oracle = (toolResult: number) => toolResult;

type Behaviour = 'healthy' | 'absent' | 'broken-start' | 'broken-warn' | 'broken-config';

function seamsFor(behaviour: Behaviour, root: string, calls: string[]): TriggerSeams {
  return {
    environment: behaviour === 'absent' ? {} : { TEMRAX_OBS_OBSERVATION_ROOT: root },
    start(argv) {
      calls.push(`start ${argv.slice(1).join(' ')}`);
      if (behaviour === 'broken-start') throw new Error('spawn failed');
    },
    warn(text) {
      calls.push(`warn ${text}`);
      if (behaviour === 'broken-warn') throw new Error('stderr closed');
    },
  };
}

test('claim 7: each tool result is the same with a healthy, an absent and a broken observer', (t) => {
  for (const result of [0, 1, 2, 3, 4]) {
    for (const behaviour of [
      'healthy',
      'absent',
      'broken-start',
      'broken-warn',
      'broken-config',
    ] as const) {
      const { root, repo } = repository(
        t,
        behaviour === 'broken-config' ? '{"observation":{"namespace":7}}' : undefined,
      );
      if (behaviour === 'broken-config')
        writeFileSync(join(repo, 'temrax.config.json'), '{ broken');
      const calls: string[] = [];
      const seen = afterResult(
        result,
        { repository: repo, tool: join(root, 'tool') },
        seamsFor(behaviour, root, calls),
      );
      assert.equal(seen, oracle(result), `${behaviour} ${result}`);
      // What the observer did, per behaviour: started only with a root named and a readable config.
      // Whether the collection was asked to start: only with a root named and a readable
      // configuration, and not when the staleness line before it could not be written.
      const expectedStart = {
        healthy: true,
        'broken-start': true,
        'broken-warn': false,
        absent: false,
        'broken-config': false,
      }[behaviour];
      assert.equal(
        calls.some((call) => call.startsWith('start ')),
        expectedStart,
        behaviour,
      );
      if (behaviour === 'absent' || behaviour === 'broken-config')
        assert.deepEqual(calls, [], behaviour);
    }
  }
});

test('with no root named on the host nothing starts and nothing is written anywhere', (t) => {
  const { root, repo } = repository(t);
  const before = readdirSync(root, { recursive: true }).sort();
  const calls: string[] = [];
  assert.equal(
    afterResult(2, { repository: repo, tool: join(root, 'tool') }, seamsFor('absent', root, calls)),
    2,
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before);
  // The detached part itself does nothing without a root either.
  const run = spawnSync(
    process.execPath,
    [STARTER, '--collect', '--repository', repo, '--tool', join(root, 'tool')],
    {
      encoding: 'utf8',
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('TEMRAX_OBS_')),
      ),
    },
  );
  assert.equal(run.status, 0);
  assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before);
});

test('the starter and the launcher call the trigger after their own result, never before', () => {
  const starter = readFileSync(STARTER, 'utf8');
  const launcher = readFileSync(LAUNCHER, 'utf8');
  assert.match(
    starter,
    /const exit = await review\(args\);[\s\S]*afterResult\(exit, \{ repository, tool \}\)/u,
  );
  assert.match(launcher, /said\.launcher === 'submitted' && said\.gate !== null/u);
  assert.match(
    launcher,
    /const exit = launch\([\s\S]*?\);[\s\S]*?return afterSubmit\(exit, \{\s*repository: input\.repository,\s*tool: input\.tool,\s*pullRequest: Number\(input\.number\),\s*enqueued,?\s*\}\);/u,
  );
});

test('the trigger names the namespace prefix, the root and the switch; any other switch value is off', (t) => {
  const { repo } = repository(t, { observation: { namespace: 'team-a' } });
  const on = observationHost(repo, {
    TEMRAX_OBS_TEAM_A_ROOT: '/store',
    TEMRAX_OBS_TEAM_A_MEASUREMENT_LINE: 'on',
  });
  assert.deepEqual(on, {
    namespace: 'team-a',
    prefix: 'TEMRAX_OBS_TEAM_A_',
    root: '/store',
    lineSwitch: true,
  });
  for (const value of ['ON', 'yes', '1', 'on ', '']) {
    const host = observationHost(repo, {
      TEMRAX_OBS_TEAM_A_ROOT: '/store',
      TEMRAX_OBS_TEAM_A_MEASUREMENT_LINE: value,
    });
    assert.equal(host.lineSwitch, false, value);
  }
  // A relative root names nothing.
  assert.equal(observationHost(repo, { TEMRAX_OBS_TEAM_A_ROOT: 'store' }).root, null);
});

test('the staleness line names the newest real report and the pending inbox, never a folder', (t) => {
  const { root } = repository(t);
  const stream = join(root, 'store', '.temrax', 'observation', 'operational');
  mkdirSync(join(stream, 'reports'), { recursive: true });
  mkdirSync(join(stream, 'inbox'), { recursive: true });
  writeFileSync(join(stream, 'reports', '20300102T030405123Z.json'), '{}');
  mkdirSync(join(stream, 'reports', '20391231T235959000Z.json'));
  writeFileSync(join(stream, 'reports', '20300230T000000000Z.json'), '{}');
  writeFileSync(join(stream, 'inbox', `${'1'.repeat(16)}-1-000001-0123456789abcdef.json`), '{}\n');
  mkdirSync(join(stream, 'inbox', `${'1'.repeat(16)}-1-000002-0123456789abcdef.json`));
  const host = {
    namespace: 'observation',
    prefix: 'TEMRAX_OBS_OBSERVATION_',
    root: join(root, 'store'),
    lineSwitch: false,
  };
  assert.equal(
    stalenessLine(host),
    'observation: last collection 2030-01-02T03:04:05Z; inbox pending 1; collection started',
  );
});

// --- the measurement line: allow-list and posting --------------------------------------------

// A report as the observer builds one, holding only what the line reads.
const amount = (maxUsd: string | null, state = 'known') => ({
  state,
  method: maxUsd === null ? null : 'upper',
  minUsd: null,
  maxUsd,
  valued: maxUsd === null ? 0 : 3,
  gaps: maxUsd === null ? { missing_rate: 1 } : {},
  longContextPossible: 0,
});
const report = {
  observedAt: '2030-01-03T00:00:00.000Z',
  deliveries: [
    {
      delivery: 'TOY.1',
      state: 'not_checked',
      reasons: ['pinned_approval_missing'],
      cost: amount('12.345678900'),
      costByPart: { review: amount('1.000000000'), qa: null, verification: null, gate: null },
      time: { secondsByPhase: { delivery: 3600.4 }, openSpans: 0 },
      coverage: { complete: false, gapEvents: { 'cost/missing_cost': 2 } },
    },
    {
      delivery: 'TOY.2',
      state: 'checked',
      reasons: [],
      cost: amount(null, 'unknown'),
      costByPart: { review: null, qa: null, verification: null, gate: null },
      time: { secondsByPhase: {}, openSpans: 1 },
      coverage: { complete: true, gapEvents: {} },
    },
  ],
} as never;

test('the posted body is the marker and one line of figures, states and identifiers only', () => {
  for (const delivery of ['TOY.1', 'TOY.2']) {
    const line = measurementLine(report, delivery)!;
    assert.ok(isMeasurementBody(`${MEASUREMENT_MARKER}\n${line}`), line);
  }
  const line = measurementLine(report, 'TOY.1')!;
  // Twins: anything beyond the allow-list is refused.
  for (const body of [
    line,
    `${MEASUREMENT_MARKER}\n${line}\nsee C:\\work\\example`,
    `${MEASUREMENT_MARKER}\n${line} · note the reviewer said yes`,
    `${MEASUREMENT_MARKER}\n${line.replace('TOY.1', 'TOY 1')}`,
    `${MEASUREMENT_MARKER}\n${line.replace('pinned_approval_missing', 'Pinned approval missing')}`,
    `${MEASUREMENT_MARKER}\n${line.replace('report 2030', 'report /home/example 2030')}`,
    `${MEASUREMENT_MARKER}\n${line}\n${MEASUREMENT_MARKER}`,
  ])
    assert.ok(!isMeasurementBody(body), body);
});

interface Platform {
  readonly comments: Map<number, string[]>;
  readonly posts: { pullRequest: number; body: string }[];
  failPost?: boolean;
  unreadable?: boolean;
}

function postSeams(
  marks: string,
  landed: readonly LandedDelivery[],
  platform: Platform,
): PostSeams {
  return {
    marks,
    landed: () => landed,
    lineOf: (delivery) => measurementLine(report, delivery),
    comments: (pullRequest) =>
      platform.unreadable ? null : (platform.comments.get(pullRequest) ?? []),
    post(pullRequest, body) {
      if (platform.failPost) return false;
      platform.posts.push({ pullRequest, body });
      platform.comments.set(pullRequest, [...(platform.comments.get(pullRequest) ?? []), body]);
      return true;
    },
  };
}

// The oracle of the posting, from the requirement: per pull request at most one comment ever, and
// none for a pull request this host did not submit.
function countPosts(platform: Platform): Map<number, number> {
  const counts = new Map<number, number>();
  for (const { pullRequest } of platform.posts)
    counts.set(pullRequest, (counts.get(pullRequest) ?? 0) + 1);
  return counts;
}

const landed = (pullRequest: number, delivery: string): LandedDelivery => ({
  pullRequest,
  delivery,
  mergedAt: '2030-01-02T00:00:00.000Z',
});

test('a landed delivery this host submitted gets its line once; one it did not submit gets none', (t) => {
  const marks = join(folder(t), 'marks');
  const platform: Platform = { comments: new Map(), posts: [] };
  recordSubmitted(marks, 11);
  recordSubmitted(marks, 11);
  const outcomes = postLandedLines(
    postSeams(marks, [landed(11, 'TOY.1'), landed(10, 'TOY.1')], platform),
  );
  assert.equal(outcomes.get(11), 'posted');
  assert.equal(outcomes.has(10), false);
  assert.ok(platform.posts[0]!.body.startsWith(`${MEASUREMENT_MARKER}\nObserver: TOY.1 `));
  // Twin: the mark is there, so a second run posts nothing.
  assert.equal(
    postLandedLines(postSeams(marks, [landed(11, 'TOY.1')], platform)).get(11),
    'already_posted',
  );
  assert.deepEqual([...countPosts(platform)], [[11, 1]]);
});

test('two hosts: only the host that submitted posts, so one comment is written', (t) => {
  const submitting = join(folder(t), 'marks-a');
  const other = join(folder(t), 'marks-b');
  const platform: Platform = { comments: new Map(), posts: [] };
  recordSubmitted(submitting, 21);
  postLandedLines(postSeams(other, [landed(21, 'TOY.1')], platform));
  postLandedLines(postSeams(submitting, [landed(21, 'TOY.1')], platform));
  postLandedLines(postSeams(other, [landed(21, 'TOY.1')], platform));
  assert.deepEqual([...countPosts(platform)], [[21, 1]]);
});

test('a marker comment without a mark is never posted again; a mark is written', (t) => {
  const marks = join(folder(t), 'marks');
  const platform: Platform = {
    comments: new Map([[12, [`${MEASUREMENT_MARKER}\nObserver: TOY.1 from before`]]]),
    posts: [],
  };
  recordSubmitted(marks, 12);
  assert.equal(
    postLandedLines(postSeams(marks, [landed(12, 'TOY.1')], platform)).get(12),
    'found_on_platform',
  );
  assert.equal(platform.posts.length, 0);
  assert.ok(existsSync(join(marks, '12.mark')));
});

test('a failed post leaves the mark and a gap note, and is never tried again', (t) => {
  const marks = join(folder(t), 'marks');
  const platform: Platform = { comments: new Map(), posts: [], failPost: true };
  recordSubmitted(marks, 13);
  assert.equal(
    postLandedLines(postSeams(marks, [landed(13, 'TOY.1')], platform)).get(13),
    'post_failed',
  );
  assert.match(readFileSync(join(marks, '13.mark'), 'utf8'), /^gap: post_failed/u);
  platform.failPost = false;
  assert.equal(
    postLandedLines(postSeams(marks, [landed(13, 'TOY.1')], platform)).get(13),
    'already_posted',
  );
  assert.equal(platform.posts.length, 0);
  // Unreadable comments: a mark with a gap note and no post either.
  recordSubmitted(marks, 14);
  platform.unreadable = true;
  assert.equal(
    postLandedLines(postSeams(marks, [landed(14, 'TOY.1')], platform)).get(14),
    'comments_unreadable',
  );
  assert.equal(platform.posts.length, 0);
});

test('a delivery the report does not hold, or a body off the allow-list, is not marked and not posted', (t) => {
  const marks = join(folder(t), 'marks');
  const platform: Platform = { comments: new Map(), posts: [] };
  recordSubmitted(marks, 15);
  recordSubmitted(marks, 16);
  assert.equal(
    postLandedLines(postSeams(marks, [landed(15, 'TOY.9')], platform)).get(15),
    'not_in_report',
  );
  const seams = {
    ...postSeams(marks, [landed(16, 'TOY.1')], platform),
    lineOf: () => 'Observer: TOY.1 checked and a free text',
  };
  assert.equal(postLandedLines(seams).get(16), 'body_refused');
  assert.equal(existsSync(join(marks, '15.mark')) || existsSync(join(marks, '16.mark')), false);
  assert.equal(platform.posts.length, 0);
});

test('the launcher records its submit only with the switch on and an enqueue; the result stays its own', (t) => {
  const { root, repo } = repository(t);
  const state = join(folder(t), 'state');
  const environment = (line: string) =>
    process.platform === 'win32'
      ? {
          TEMRAX_OBS_OBSERVATION_ROOT: root,
          TEMRAX_OBS_OBSERVATION_MEASUREMENT_LINE: line,
          ['LOCALAPPDATA']: state,
        }
      : {
          TEMRAX_OBS_OBSERVATION_ROOT: root,
          TEMRAX_OBS_OBSERVATION_MEASUREMENT_LINE: line,
          XDG_STATE_HOME: state,
        };
  const seams = (line: string): TriggerSeams => ({
    environment: environment(line),
    start() {},
    warn() {},
  });
  const input = { repository: repo, tool: join(root, 'tool'), pullRequest: 31, enqueued: true };
  assert.equal(afterSubmit(2, input, seams('on')), 2);
  assert.equal(afterSubmit(0, input, seams('off')), 0);
  // Exit 0 without an enqueue (already queued or merged on another host's submit) records nothing.
  assert.equal(afterSubmit(0, { ...input, enqueued: false }, seams('on')), 0);
  const marks = marksFolder(repo, root, environment('on'))!;
  assert.equal(existsSync(join(marks, '31.submitted')), false);
  assert.equal(afterSubmit(0, input, seams('on')), 0);
  assert.equal(existsSync(join(marks, '31.submitted')), true);
});

test('the marks folder is never inside the observation root or the repository, and never a link', (t) => {
  const { root, repo } = repository(t);
  const named = (base: string) =>
    process.platform === 'win32' ? { ['LOCALAPPDATA']: base } : { XDG_STATE_HOME: base };
  const outside = join(folder(t), 'state');
  assert.ok(marksFolder(repo, root, named(outside)));
  assert.equal(marksFolder(repo, root, named(join(root, 'inside'))), null);
  // A child whose name begins with two dots is inside too.
  assert.equal(marksFolder(repo, root, named(join(root, '..state'))), null);
  assert.equal(marksFolder(repo, join(root, 'store'), named(join(repo, '..state'))), null);
  assert.equal(marksFolder(repo, join(root, 'store'), named(join(repo, 'state'))), null);
  // A link on the way: the named folder is a junction to another place.
  const target = join(folder(t), 'elsewhere');
  mkdirSync(target);
  const link = join(folder(t), 'linked');
  symlinkSync(target, link, 'junction');
  assert.equal(marksFolder(repo, root, named(link)), null);
});

test('the report is read only at its own form of name, as a regular file in the namespace', (t) => {
  const { root } = repository(t);
  const reports = join(root, '.temrax', 'observation', 'operational', 'reports');
  mkdirSync(reports, { recursive: true });
  writeFileSync(join(reports, '20300102T030405123Z.json'), '{}');
  const good = '.temrax/observation/operational/reports/20300102T030405123Z.json';
  assert.equal(reportFile(root, 'observation', good), join(reports, '20300102T030405123Z.json'));
  for (const named of [
    '../outside/20300102T030405123Z.json',
    '.temrax/observation/operational/reports/../../../../x.json',
    '.temrax/other/operational/reports/20300102T030405123Z.json',
    '/abs/.temrax/observation/operational/reports/20300102T030405123Z.json',
    '.temrax/observation/operational/reports/20300102T030405123Z.md',
    7,
  ])
    assert.equal(reportFile(root, 'observation', named), null, String(named));
  // A folder of that name, and a missing file, are no report.
  mkdirSync(join(reports, '20300103T000000000Z.json'));
  assert.equal(
    reportFile(
      root,
      'observation',
      '.temrax/observation/operational/reports/20300103T000000000Z.json',
    ),
    null,
  );
  assert.equal(
    reportFile(
      root,
      'observation',
      '.temrax/observation/operational/reports/20300104T000000000Z.json',
    ),
    null,
  );
});

test('the allow-list names exactly the product identifiers', () => {
  const unionOf = (file: string, type: string) => {
    const text = readFileSync(new URL(`../../packages/${file}`, import.meta.url), 'utf8');
    const block = new RegExp(`export type ${type} =([^;]+);`, 'u').exec(text)![1]!;
    return [...block.matchAll(/'([a-z_]+)'/gu)].map((match) => match[1]!).sort();
  };
  assert.deepEqual(
    [...LINE_IDENTIFIERS.predicateReasons].sort(),
    unionOf('observer/src/predicates.ts', 'PredicateReason'),
  );
  assert.deepEqual(
    [...LINE_IDENTIFIERS.valuationGaps].sort(),
    unionOf('pricing/src/valuation.ts', 'ValuationGap'),
  );
  assert.deepEqual(
    [...LINE_IDENTIFIERS.gapReasons].sort(),
    unionOf('schema/src/observer-event-types.ts', 'GapReason'),
  );
  // Twins: a reason or gap name that is no product identifier is refused.
  const line = measurementLine(report, 'TOY.1')!;
  for (const body of [
    line.replace('pinned_approval_missing', 'session_abc'),
    line.replace('cost/missing_cost', 'cost/home_user'),
    line.replace('(known, upper,', '(known, guessed,'),
  ])
    assert.ok(!isMeasurementBody(`${MEASUREMENT_MARKER}\n${body}`), body);
});

// Runs a script whose standard error the parent closes at once; the script writes after a pause.
function runWithClosedStderr(script: string): Promise<number | null> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr!.destroy();
    child.on('exit', (code) => done(code));
  });
}

test('claim 7: a closed standard error never changes the tool result', async (t) => {
  const { root, repo } = repository(t);
  const script = join(folder(t), 'closed-stderr.ts');
  const body = (warn: string) =>
    [
      `import { afterResult, hostTriggerSeams } from ${JSON.stringify(pathToFileURL(STARTER).href)};`,
      'await new Promise((resolve) => setTimeout(resolve, 300));',
      `const seams = { ...hostTriggerSeams, ${warn} environment: { TEMRAX_OBS_OBSERVATION_ROOT: ${JSON.stringify(root)} }, start() {} };`,
      `process.exitCode = afterResult(3, { repository: ${JSON.stringify(repo)}, tool: ${JSON.stringify(root)} }, seams);`,
      // The tool writes a little more afterwards, as the starter's exit path may.
      'for (let index = 0; index < 50; index++) process.stderr.write("x".repeat(1024));',
    ].join('\n');
  writeFileSync(script, body(''));
  assert.equal(await runWithClosedStderr(script), oracle(3));
  // Twin: the same script with an open standard error.
  assert.equal(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, oracle(3));
});
