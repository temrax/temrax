import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseVerifyResult } from '../../packages/schema/src/verify-result.ts';
import { placesOf } from '../../packages/cli/src/places.ts';
import { verifyPlaces } from '../../packages/cli/src/verify-plan.ts';
import {
  loadJournal,
  localEvidenceStore,
  readGreenPointer,
  readGreenRecord,
} from '../../packages/verify/src/index.ts';
import { measureInChild, parseProbeArgs, runAgeProbe } from '../age-probe.ts';
import { buildReport, evaluateAxis, formatMarkdown } from '../age-probe/evaluate.ts';
import {
  buildJobsFixture,
  buildRunsFixture,
  resolveGitExecutable,
  seedVerifyError,
} from '../age-probe/fixtures.ts';
import type { Measurement, Sample, AgeProbeReport } from '../age-probe/types.ts';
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
  gitStarts: 8,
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

const required = ['decisions', 'runs-known', 'runs-unknown', 'jobs', 'reuse'] as const;
const sample = (overrides: Partial<Measurement> = {}): Sample => ({
  cold: sampleMeasurement(overrides),
  warm: sampleMeasurement(overrides),
});

function completeSamples(): AgeProbeReport['samples'] {
  return Object.fromEntries(
    required.map((axis) => [
      axis,
      {
        small: Array.from({ length: 5 }, () => sample()),
        large: Array.from({ length: 5 }, () => sample()),
      },
    ]),
  );
}

test('every row allows exactly 2,475 additional ms and 20% more starts regardless of work volume', () => {
  const samples = completeSamples();
  for (const axis of required)
    samples[axis]!.large.fill(
      sample({
        starts: 12,
        wallMs: 2675,
        bytes: 1e9,
        decodedEntries: 50000,
        peakRssMB: 2000,
      }),
    );
  const report = buildReport(50, 5000, samples);
  assert.equal(report.passed, true);
  assert.equal(report.axes.length, 10);
  assert.match(formatMarkdown(report), /1000000000.*50000.*2000/u);
});

test('a fraction of a millisecond over the time budget fails even if display rounds down', () => {
  const samples = completeSamples();
  samples.reuse!.large.fill({ ...sample(), warm: sampleMeasurement({ wallMs: 2675.001 }) });
  const report = buildReport(50, 5000, samples);
  assert.equal(report.passed, false);
  assert.equal(report.failing.length, 1);
  assert.match(formatMarkdown(report), /reuse warm .*wall.*2475 ms/u);
});

test('the time budget scales with the difference in entries', () => {
  const check = (wallMs: number) =>
    evaluateAxis('jobs', 'cold', 50, 500, sampleMeasurement(), sampleMeasurement({ wallMs }))
      .failures;
  assert.deepEqual(check(425), []);
  assert.equal(check(425.01).length, 1);
});

test('one start above 20% fails even when the displayed ratio would round to 1.20', () => {
  const check = (small: number, large: number) =>
    evaluateAxis(
      'runs-unknown',
      'cold',
      50,
      5000,
      sampleMeasurement({ starts: small }),
      sampleMeasurement({ starts: large }),
    ).failures;
  assert.deepEqual(check(250, 300), []);
  assert.match(check(250, 301)[0]!, /starts/u);
  assert.deepEqual(check(0, 0), []);
  assert.equal(check(0, 1).length, 1);
});

test('five measurements give independent medians and retain the raw runs', () => {
  const samples = completeSamples();
  samples.jobs!.large = [9, 100, 10, 1, 5].map((n, i) =>
    sample({ wallMs: n, starts: 10 - i, gitStarts: i }),
  );
  const report = buildReport(50, 5000, samples);
  assert.equal(report.passed, true);
  const jobs = report.axes.find((row) => row.axis === 'jobs')!;
  assert.equal(jobs.large.wallMs, 9);
  assert.equal(jobs.large.starts, 8);
  assert.equal(jobs.large.gitStarts, 2);
  assert.equal(report.samples.jobs!.large[1]!.cold.wallMs, 100);
});

test('missing rows, failed workers and incomplete measurements cannot pass', () => {
  for (const axis of required) {
    const samples = completeSamples();
    delete samples[axis];
    const report = buildReport(50, 5000, samples);
    assert.equal(report.passed, false);
    assert.ok(report.failing[0]!.includes(axis));
  }
  const incomplete = completeSamples();
  incomplete['runs-known']!.small.pop();
  assert.equal(buildReport(50, 5000, incomplete).passed, false);
  const invalid = completeSamples();
  invalid.jobs!.large[4] = sample({ wallMs: NaN });
  assert.equal(buildReport(50, 5000, invalid).passed, false);
  const failed = buildReport(50, 5000, completeSamples(), { decisions: 'run failed' });
  assert.equal(failed.passed, false);
  assert.match(formatMarkdown(failed), /decisions .*run failed/u);
});

test('a failed seed leaves reuse a clean fixture and reports the first cause', async (t) => {
  t.mock.method(console, 'error', () => {});
  const result = await runAgeProbe(
    { smallScale: 2, largeScale: 4, axes: required, outDir: null },
    async (axis, dir) => {
      mkdirSync(join(dir, 'origin'));
      if (axis === 'runs-known')
        throw seedVerifyError(3, [
          '{"command":"verify","exit":3,"refusal":"helper_start_failed","message":"secondary detail"}',
        ]);
      if (axis === 'jobs') throw new Error('Seed readView failed: end_unconfirmed');
      return {};
    },
    ({ axis }) => {
      if (axis === 'runs-unknown')
        throw new Error(
          'Worker failed: file:///tmp/worker.ts:111\nError: observe failed\n    at measure',
        );
      return sample();
    },
  );
  assert.equal(result.passed, false);
  assert.equal(result.samples.reuse?.large.length, 5);
  assert.deepEqual(result.failing, [
    'runs-known — Seed verify run failed (3): helper_start_failed',
    'runs-unknown — Error: observe failed',
    'jobs — Seed readView failed: end_unconfirmed',
  ]);
  const summary = formatMarkdown(result);
  assert.match(summary, /runs-known .*helper_start_failed/u);
  assert.match(summary, /jobs .*end_unconfirmed/u);
  assert.doesNotMatch(summary, /secondary detail|worker\.ts|at measure/u);
});

test('age probe CLI parser accepts valid options and refuses invalid flags or scales', () => {
  assert.deepEqual(parseProbeArgs([]).axes, required);
  assert.throws(() => parseProbeArgs(['--scales', '50,50']), /Invalid --scales/u);
  assert.throws(() => parseProbeArgs(['--scales', '5000,50']), /Invalid --scales/u);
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
  assert.doesNotMatch(workflow, /:\s*write|secrets\.|ci-gate/u);
  const uses = [...workflow.matchAll(/uses:\s+([^\s#]+)/gu)].map((match) => match[1]!);
  assert.ok(uses.length >= 4);
  for (const ref of uses) assert.match(ref, /@[0-9a-f]{40}$/u, `unpinned action ${ref}`);
  assert.match(
    workflow,
    /node scripts\/age-probe\.ts --scales "\$SCALES" --out "\$RUNNER_TEMP\/age-probe"/u,
  );
});

test('the Windows age probe matches the pins, keeper and owner setup in the package tests', () => {
  const workflows = new URL('../../.github/workflows/', import.meta.url);
  const probe = readFileSync(new URL('age-probe.yml', workflows), 'utf8');
  const ci = readFileSync(new URL('ci.yml', workflows), 'utf8');
  const part = ci.split('  windows-test-part:\n')[1]!.split('  windows-proof:\n')[0]!;
  for (const pin of ci.match(/^  PNPM_\w+: .+$/gmu)!) assert.ok(probe.includes(pin.trim()));
  for (const pin of part.match(/(?:uses:|node-version:) .+$/gmu)!) assert.ok(probe.includes(pin));
  assert.match(probe, /uses: pnpm\/action-setup@.+\n +if: runner.os == 'Linux'/u);
  for (const step of [
    'Cache the pnpm archive',
    'Install the pinned pnpm with a checked digest',
    'Verify the checked-out commit',
    'Cache the archive of the Windows keeper runtime',
    'Install the pinned runtime of the Windows keeper',
  ])
    assert.ok(probe.includes(`name: ${step}\n        if: runner.os == 'Windows'`));
  const install = part.match(/node scripts\/keeper-runtime\.ts install .+/u)![0];
  const setup = part.slice(part.indexOf('Add-Type'), part.indexOf('$files ='));
  const windows = probe.split('Run age probe on Windows')[1]!.split('Run age probe on Linux')[0]!;
  assert.match(windows, /if: runner.os == 'Windows'/u);
  assert.ok(probe.indexOf(install) >= 0 && probe.indexOf(install) < probe.indexOf(windows));
  assert.ok(windows.includes(setup + 'node scripts/age-probe.ts --scales "$env:SCALES"'));
  assert.match(
    windows,
    /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}\s+node -p "process.platform \+ '=passed'" >> \$env:GITHUB_OUTPUT/u,
  );
});

test('both machines must finish successfully even if the matrix loses a runner', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/age-probe.yml', import.meta.url),
    'utf8',
  );
  assert.match(workflow, /fail-fast: false/u);
  assert.match(workflow, /os: \[ubuntu-latest, windows-latest\]/u);
  assert.match(workflow, /runs-on: \$\{\{ matrix.os \}\}\s+timeout-minutes: 15/u);
  assert.match(workflow, /name: age-probe-report-\$\{\{ runner.os \}\}/u);
  assert.match(workflow, /needs: age-probe\s+if: always\(\)/u);
  assert.ok(workflow.includes("process.platform + '=passed'"));
  for (const [platform, step] of Object.entries({ linux: 'probe', win32: 'windows' })) {
    assert.ok(workflow.includes(`steps.${step}.outputs.${platform}`));
    assert.ok(workflow.includes('needs.age-probe.outputs.' + platform));
  }
  const expected = workflow.match(/run: test "\$RESULT\/\$LINUX\/\$WINDOWS" = "([^"]+)"/u)?.[1];
  assert.equal(expected, 'success/passed/passed');
  for (const missing of [
    'failure/passed/passed',
    'cancelled/passed/passed',
    'success//passed',
    'success/passed/',
  ])
    assert.notEqual(missing, expected);
});

test('real workers measure cold and warm stores and flag incomplete coverage', async () => {
  const result = await runAgeProbe({
    smallScale: 2,
    largeScale: 6,
    axes: ['verdicts-read', 'verdicts-history', 'decisions'],
    outDir: null,
    verdictPathCount: 4,
  });
  assert.equal(result.axes.length, 6, formatMarkdown(result));
  for (const row of result.axes) {
    assert.ok(row.small.gitStarts > 0, row.axis);
    assert.ok(row.small.starts >= row.small.gitStarts);
    assert.ok(row.large.bytes > row.small.bytes, row.axis);
    if (row.axis === 'verdicts-history') assert.equal(row.large.decodedEntries, 0);
    else assert.ok(row.large.decodedEntries > row.small.decodedEntries, row.axis);
    assert.ok(row.large.peakRssMB > 0);
  }
  assert.equal(result.passed, false);
  assert.ok(result.failing.some((item) => item.includes('reuse')));
});

test('runs fixture generates schema-valid VerifyResult and discoverable green pointers for every replicated run', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-age-runs-valid-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const git = resolveGitExecutable();
  const meta = await buildRunsFixture(scratch, git, 4);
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
    assert.ok(candidates.has(record.binding.head));
    const journal = loadJournal(meta.journalStoreDir!, journalRunId);
    assert.ok(journal.dispatches.length > 0);
    assert.ok(journal.dispatches.every((entry) => entry.terminal?.entry === 'end'));
    greenRuns.add(record.run);
  }
  assert.equal(greenRuns.size, 4);
  const payload = { git, meta, repetition: 0 };
  // The worker checks the production source tally and the original digest on both calls.
  const known = measureInChild({ ...payload, axis: 'runs-known' }, scratch);
  assert.ok(known.cold.gitStarts > 0);
  const reused = measureInChild({ ...payload, axis: 'reuse' }, scratch);
  assert.ok(reused.cold.gitStarts > 0 && reused.warm.gitStarts > 0);
  assert.equal(readdirSync(meta.journalStoreDir!).length, 4);
  assert.throws(
    () =>
      measureInChild(
        { ...payload, axis: 'reuse', repetition: 1, meta: { ...meta, green: '0'.repeat(64) } },
        scratch,
      ),
    /did not reuse the seed/u,
  );
});

test('observe excludes all unknown candidates on both reads', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-age-foreign-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const git = resolveGitExecutable();
  const meta = await buildRunsFixture(scratch, git, 4, 'unknown');
  assert.equal(meta.expected, '0');
  const places = verifyPlaces(placesOf(meta.home!).state);
  const candidates = readdirSync(places.results).map(
    (run) =>
      parseVerifyResult(readFileSync(join(places.results, run, 'verify-result.json'), 'utf8'))
        .candidate,
  );
  assert.equal(new Set(candidates).size, 4);
  assert.ok(!candidates.includes(meta.head!));
  const result = measureInChild({ axis: 'runs-unknown', meta, git, repetition: 0 }, scratch);
  assert.ok(result.cold.gitStarts > 0 && result.warm.gitStarts > 0);
});

test('the supervised readers count nested Git starts and restore the initial generations', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-age-jobs-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const git = resolveGitExecutable();
  const meta = await buildJobsFixture(scratch, git, 6);
  const result = measureInChild({ axis: 'jobs', meta, git, repetition: 0 }, scratch);
  for (const row of [result.cold, result.warm]) {
    assert.ok(row.byCommand['supervised node']!.count > 0);
    assert.ok(row.gitStarts > 0 && row.starts > row.gitStarts);
  }
  const generations = readdirSync(placesOf(meta.home!).gitJobDirectory).filter((name) =>
    name.startsWith('generation-'),
  );
  assert.equal(generations.length, 6);
});
