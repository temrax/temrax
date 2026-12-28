import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseVerifyResult } from '../../packages/schema/src/verify-result.ts';
import { placesOf } from '../../packages/cli/src/places.ts';
import { verifyPlaces } from '../../packages/cli/src/verify-plan.ts';
import {
  localEvidenceStore,
  readGreenPointer,
  readGreenRecord,
} from '../../packages/verify/src/index.ts';
import { parseProbeArgs, runAgeProbe } from '../age-probe.ts';
import { buildReport, evaluateAxis, formatMarkdown } from '../age-probe/evaluate.ts';
import { buildRunsFixture, resolveGitExecutable } from '../age-probe/fixtures.ts';
import type { Measurement } from '../age-probe/types.ts';
import { report } from '../ci/daily-issue.ts';
import { recentFullRun } from '../ci/full-ci.ts';

const repository = { id: 71, full_name: 'temrax/temrax' };
const run = {
  id: 103,
  run_attempt: 1,
  repository,
  head_repository: repository,
  head_branch: 'main',
  head_sha: 'a'.repeat(40),
  path: '.github/workflows/ci.yml',
  event: 'schedule',
  created_at: '2030-01-02T00:00:00Z',
  status: 'completed',
  conclusion: 'success',
};
const red = { repository, workflow_run: { ...run, conclusion: 'failure' } };

test('only an unsuccessful scheduled CI on main creates or updates the daily issue', () => {
  const action = report(red, () => []);
  assert.deepEqual(action?.args, ['create', '--title', 'Daily CI on main needs attention']);
  assert.ok(action?.body.includes('https://github.com/temrax/temrax/actions/runs/103/attempts/1'));
  assert.ok(action?.body.includes(run.head_sha));
  const issue = {
    title: 'Daily CI on main needs attention',
    number: 42,
    state: 'open',
    user: { login: 'github-actions[bot]' },
  };
  const issues = [
    { ...issue, number: 1, user: { login: 'somebody' } },
    { ...issue, number: 2, pull_request: {} },
    { ...issue, number: 3, state: 'closed' },
    issue,
  ];
  assert.deepEqual(report(red, () => issues)?.args, ['comment', '42']);
  assert.deepEqual(
    report({ repository, workflow_run: { ...run, conclusion: 'cancelled' } }, () => issues)?.args,
    ['comment', '42'],
  );
  for (const change of [
    { conclusion: 'success' },
    { event: 'pull_request' },
    { event: 'workflow_dispatch' },
    { head_branch: 'topic' },
    { path: '.github/workflows/release.yml' },
    { head_repository: { id: 92 } },
    { status: 'in_progress' },
  ]) {
    assert.equal(
      report({ repository, workflow_run: { ...red.workflow_run, ...change } }, () =>
        assert.fail('no API call expected'),
      ),
      undefined,
    );
  }
  assert.throws(
    () =>
      report({ repository, workflow_run: { ...red.workflow_run, head_sha: 'invalid' } }, () => []),
    /invalid daily run/,
  );
});

test('only a recent full result can enable mapped groups, a later cancelled run blocks them', async () => {
  const jobs = ['plan', 'ci-gate', 'windows-proof', 'windows-test (part 1 of 1)'].map((name) => ({
    name,
    ...run,
    run_id: 103,
  }));
  const now = Date.parse(run.created_at) + 1000;
  const daily =
    (overrides: Partial<typeof run> = {}, matrix = jobs, manual: Partial<typeof run>[] = []) =>
    async (path: string) => {
      if (path === '/actions/runs/103/attempts/1/jobs?per_page=100')
        return { total_count: matrix.length, jobs: matrix };
      const records = path.includes('event=schedule') ? [{ ...run, ...overrides }] : manual;
      return { total_count: records.length, workflow_runs: records };
    };
  assert.equal(await recentFullRun(daily(), now), true);
  assert.equal(await recentFullRun(daily(), now + 86_400_000), false);
  assert.equal(await recentFullRun(daily(), now - 2000), false);
  assert.equal(await recentFullRun(daily({ conclusion: 'failure' }), now), false);
  assert.equal(await recentFullRun(daily({}, jobs.slice(0, -1)), now), false);
  assert.equal(
    await recentFullRun(
      daily({}, jobs, [{ ...run, event: 'workflow_dispatch', id: 104, conclusion: 'cancelled' }]),
      now,
    ),
    false,
  );
  assert.equal(
    await recentFullRun(
      daily({ id: 100, conclusion: 'cancelled' }, jobs, [{ ...run, event: 'workflow_dispatch' }]),
      now,
    ),
    true,
  );
  assert.equal(
    await recentFullRun(async () => {
      throw new Error('unreadable');
    }, now),
    false,
  );
});

const sampleMeasurement = (overrides: Partial<Measurement> = {}): Measurement => ({
  starts: 10,
  byCommand: {},
  bytes: 1000,
  childStdoutBytes: 800,
  fsReadBytes: 200,
  decodedEntries: 50,
  jsonParses: 50,
  fsTextReads: 0,
  peakRssMB: 100,
  wallMs: 200,
  ...overrides,
});

test('age probe enforces <= 20% growth on work metrics and isolates the 0.5 s per 1,000 rule to verdicts-read', () => {
  const base = sampleMeasurement();
  // Exact 1.20x passes on growth-cap axes.
  const atLimit = sampleMeasurement({
    starts: 12,
    bytes: 1200,
    decodedEntries: 60,
    peakRssMB: 120,
    wallMs: 240,
  });
  const okDecisions = evaluateAxis('decisions', 50, 5000, base, atLimit);
  assert.equal(okDecisions.passed, true);

  // 1.21x on any single work metric fails red and appears in the failing list.
  const overBytes = sampleMeasurement({ bytes: 1210 });
  const redJobs = evaluateAxis('jobs', 50, 5000, base, overBytes);
  assert.equal(redJobs.passed, false);
  assert.deepEqual(
    redJobs.checks.filter((c) => !c.passed).map((c) => c.metric),
    ['bytes'],
  );

  // Unrounded boundary twins: 250 -> 300 (+20.0%) passes, 250 -> 301 (+20.4%) fails even though 1.204 rounds to 1.20.
  assert.equal(
    evaluateAxis(
      'decisions',
      50,
      5000,
      sampleMeasurement({ bytes: 250 }),
      sampleMeasurement({ bytes: 300 }),
    ).passed,
    true,
  );
  assert.equal(
    evaluateAxis(
      'decisions',
      50,
      5000,
      sampleMeasurement({ bytes: 250 }),
      sampleMeasurement({ bytes: 301 }),
    ).passed,
    false,
  );
  // Unrounded RSS twins: 102400 -> 122880 KiB (+20.0%) passes; +1 4 KiB page (122884 KiB) fails.
  assert.equal(
    evaluateAxis(
      'decisions',
      50,
      5000,
      sampleMeasurement({ peakRssMB: 102400 / 1024 }),
      sampleMeasurement({ peakRssMB: 122880 / 1024 }),
    ).passed,
    true,
  );
  assert.equal(
    evaluateAxis(
      'decisions',
      50,
      5000,
      sampleMeasurement({ peakRssMB: 102400 / 1024 }),
      sampleMeasurement({ peakRssMB: 122884 / 1024 }),
    ).passed,
    false,
  );
  // Unrounded wallMs twins on growth-cap axes: 250 -> 300 (+20.0%) passes; 250 -> 300.5 (+20.2%) fails.
  assert.equal(
    evaluateAxis(
      'commits',
      50,
      5000,
      sampleMeasurement({ wallMs: 250 }),
      sampleMeasurement({ wallMs: 300 }),
    ).passed,
    true,
  );
  const redWall = evaluateAxis(
    'commits',
    50,
    5000,
    sampleMeasurement({ wallMs: 250 }),
    sampleMeasurement({ wallMs: 300.5 }),
  );
  assert.equal(redWall.passed, false);
  assert.deepEqual(
    redWall.checks.filter((c) => !c.passed).map((c) => c.metric),
    ['wallMs'],
  );

  // 0 -> 1 growth is infinite and fails red.
  const redZero = evaluateAxis(
    'runs',
    50,
    5000,
    sampleMeasurement({ decodedEntries: 0 }),
    sampleMeasurement({ decodedEntries: 1 }),
  );
  assert.equal(redZero.passed, false);

  // Full verdict read uses the <= 500 ms per 1,000 entries exception exclusively (unrounded: 2500 passes, 2500.2 fails).
  const fastVerdicts = evaluateAxis(
    'verdicts-read',
    50,
    5000,
    base,
    sampleMeasurement({ bytes: 100_000_000, decodedEntries: 5000, wallMs: 2500 }),
  );
  assert.equal(fastVerdicts.passed, true);
  assert.equal(
    evaluateAxis('verdicts-read', 50, 5000, base, sampleMeasurement({ wallMs: 2500.2 })).passed,
    false,
  );
  const slowVerdicts = evaluateAxis(
    'verdicts-read',
    50,
    5000,
    base,
    sampleMeasurement({ wallMs: 2501 }),
  );
  assert.equal(slowVerdicts.passed, false);

  const summary = buildReport(50, 5000, [okDecisions, redJobs, slowVerdicts]);
  assert.equal(summary.passed, false);
  assert.deepEqual(
    summary.failing.map((item) => item.axis),
    ['jobs', 'verdicts-read'],
  );
  const md = formatMarkdown(summary);
  assert.match(md, /Status: \*\*RED\*\* \(2 of 3 axes over target\)/u);
  assert.match(md, /## Failing axes \(red list\)/u);
  assert.match(md, /- \*\*jobs\*\*: bytes:/u);
  assert.match(md, /- \*\*verdicts-read\*\*: wallMsPer1000=500\.2 ms/u);
});

test('age probe CLI parser accepts valid options and refuses invalid flags or scales', () => {
  const parsed = parseProbeArgs([
    '--scales',
    '10,200',
    '--axes',
    'verdicts-read,decisions',
    '--verdict-paths',
    '16',
  ]);
  assert.equal(parsed.smallScale, 10);
  assert.equal(parsed.largeScale, 200);
  assert.deepEqual(parsed.axes, ['verdicts-read', 'decisions']);
  assert.equal(parsed.verdictPathCount, 16);
  assert.throws(() => parseProbeArgs(['--scales', '0,10']), /Invalid --scales/u);
  assert.throws(() => parseProbeArgs(['--axes', 'unknown']), /Invalid --axes/u);
  assert.throws(() => parseProbeArgs(['--bogus']), /Unknown option/u);
});

test('nightly age-probe workflow pins all actions, uses read-only permissions, and stays separate from ci-gate', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const workflow = readFileSync(join(root, '.github/workflows/age-probe.yml'), 'utf8');
  assert.match(workflow, /schedule:\n\s+- cron:/u);
  assert.match(workflow, /workflow_dispatch:/u);
  assert.match(workflow, /permissions:\n\s+contents: read/u);
  assert.doesNotMatch(workflow, /write|secrets\.|ci-gate/u);
  const uses = [...workflow.matchAll(/uses:\s+([^\s#]+)/gu)].map((match) => match[1]!);
  assert.ok(uses.length >= 4);
  for (const ref of uses) assert.match(ref, /@[0-9a-f]{40}$/u, `unpinned action ${ref}`);
  assert.match(
    workflow,
    /node scripts\/age-probe\.ts --scales "\$SCALES" --out "\$RUNNER_TEMP\/age-probe"/u,
  );
});

test('age probe measures real isolated child-process starts, bytes, and decoded entries across store axes', async () => {
  const result = await runAgeProbe({
    smallScale: 2,
    largeScale: 6,
    axes: ['verdicts-read', 'verdicts-history', 'decisions'],
    outDir: null,
    verdictPathCount: 4,
  });
  assert.equal(result.axes.length, 3);
  for (const axis of result.axes) {
    assert.ok(axis.small.starts > 0, `${axis.axis} small starts`);
    assert.ok(axis.large.bytes > axis.small.bytes, `${axis.axis} bytes grow`);
    if (axis.axis === 'verdicts-history') {
      // History check stays isolated from full N-verdict JSON blob decoding.
      assert.equal(axis.small.decodedEntries, 0);
      assert.equal(axis.large.decodedEntries, 0);
    } else {
      assert.ok(axis.large.decodedEntries > axis.small.decodedEntries, `${axis.axis} decoded grow`);
    }
    assert.ok(axis.large.peakRssMB > 0, `${axis.axis} peakRssMB`);
  }
  assert.equal(result.passed, false);
  assert.ok(result.failing.some((item) => item.axis === 'decisions'));
});

test('runs fixture generates schema-valid VerifyResult and discoverable green pointers for every replicated run', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-age-runs-valid-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const meta = await buildRunsFixture(scratch, resolveGitExecutable(), 4);
  const places = verifyPlaces(placesOf(meta.home!).state);
  const runFolders = readdirSync(places.results);
  assert.equal(runFolders.length, 4);
  const candidates = new Set<string>();
  for (const runId of runFolders) {
    const parsed = parseVerifyResult(
      readFileSync(join(places.results, runId, 'verify-result.json'), 'utf8'),
    );
    assert.equal(parsed.run, runId);
    assert.equal(parsed.verdict, 'passed');
    candidates.add(parsed.candidate);
  }
  assert.equal(candidates.size, 4);

  const journalRuns = readdirSync(meta.journalStoreDir!);
  assert.equal(journalRuns.length, 4);
  const evidence = localEvidenceStore(places.evidence);
  const greenRuns = new Set<string>();
  for (const journalRunId of journalRuns) {
    const digest = readGreenPointer(meta.journalStoreDir!, journalRunId);
    assert.ok(digest, `expected discoverable green pointer for ${journalRunId}`);
    const record = await readGreenRecord(evidence, digest);
    assert.ok(record, `expected readable green record for ${journalRunId}`);
    assert.equal(record.run, journalRunId);
    greenRuns.add(record.run);
  }
  assert.equal(greenRuns.size, 4);
});
