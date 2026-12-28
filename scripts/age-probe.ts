/**
 * V1.278 Age Probe: compares the same delivery at 50 and 5,000 entries across
 * verdicts, decisions, verify runs, shared supervisor jobs, and commits.
 * Exits 0 when every axis meets the target, 1 when any axis is red.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildReport, evaluateAxis, formatMarkdown } from './age-probe/evaluate.ts';
import {
  buildCommitsFixture,
  buildDecisionFixture,
  buildJobsFixture,
  buildRunsFixture,
  buildVerdictFixture,
  resolveGitExecutable,
} from './age-probe/fixtures.ts';
import {
  ALL_AXES,
  type AgeProbeReport,
  type AxisName,
  type AxisReport,
  type Measurement,
  type WorkerPayload,
} from './age-probe/types.ts';

const HOOK_URL = pathToFileURL(fileURLToPath(new URL('./age-probe/hook.ts', import.meta.url))).href;
const WORKER_PATH = fileURLToPath(new URL('./age-probe/worker.ts', import.meta.url));

export interface ProbeOptions {
  readonly smallScale: number;
  readonly largeScale: number;
  readonly axes: readonly AxisName[];
  readonly outDir: string | null;
  readonly verdictPathCount?: number;
}

export function parseProbeArgs(argv: readonly string[]): ProbeOptions {
  let smallScale = 50;
  let largeScale = 5000;
  let axes: readonly AxisName[] = ALL_AXES;
  let outDir: string | null = null;
  let verdictPathCount: number | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--scales') {
      const value = argv[++i];
      const parts = (value ?? '').split(',').map((part) => Number(part.trim()));
      if (parts.length !== 2 || parts.some((n) => !Number.isInteger(n) || n < 1)) {
        throw new Error(`Invalid --scales value: ${value ?? ''}`);
      }
      smallScale = parts[0]!;
      largeScale = parts[1]!;
    } else if (arg === '--axes') {
      const value = argv[++i] ?? '';
      const chosen = value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      if (chosen.length === 0 || chosen.some((name) => !ALL_AXES.includes(name as AxisName))) {
        throw new Error(`Invalid --axes value: ${value}`);
      }
      axes = chosen as AxisName[];
    } else if (arg === '--out') {
      const value = argv[++i];
      if (!value) throw new Error('--out requires a folder path');
      outDir = resolve(value);
    } else if (arg === '--verdict-paths') {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1) throw new Error('Invalid --verdict-paths value');
      verdictPathCount = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return {
    smallScale,
    largeScale,
    axes,
    outDir,
    ...(verdictPathCount === undefined ? {} : { verdictPathCount }),
  };
}

function measureInChild(payload: WorkerPayload, workDir: string): Measurement {
  const payloadFile = join(workDir, 'payload.json');
  const outFile = join(workDir, 'measurement.json');
  writeFileSync(payloadFile, JSON.stringify(payload));
  const result = spawnSync(process.execPath, ['--import', HOOK_URL, WORKER_PATH, payloadFile], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, TEMRAX_AGE_PROBE_OUT: outFile },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `Age probe worker failed for ${payload.axis} (exit ${result.status}): ${result.stderr || result.stdout}`,
    );
  }
  return JSON.parse(readFileSync(outFile, 'utf8')) as Measurement;
}

async function buildFixture(
  axis: AxisName,
  dir: string,
  git: string,
  count: number,
  verdictPathCount: number,
): Promise<Record<string, string>> {
  switch (axis) {
    case 'verdicts-read':
    case 'verdicts-history':
      return buildVerdictFixture(dir, git, count, verdictPathCount);
    case 'decisions':
      return buildDecisionFixture(dir, git, count);
    case 'runs':
      return buildRunsFixture(dir, git, count);
    case 'jobs':
      return buildJobsFixture(dir, git, count);
    case 'commits':
      return buildCommitsFixture(dir, git, count);
  }
}

export async function runAgeProbe(options: ProbeOptions): Promise<AgeProbeReport> {
  const git = resolveGitExecutable();
  const pathCount = options.verdictPathCount ?? 400;
  const root = mkdtempSync(join(tmpdir(), 'temrax-age-probe-'));
  const reports: AxisReport[] = [];
  // Reuse the generated verdict fixture when both verdict axes run together.
  const verdictCache = new Map<
    number,
    { readonly dir: string; readonly meta: Record<string, string> }
  >();
  try {
    for (const axis of options.axes) {
      const measurements: Measurement[] = [];
      for (const scale of [options.smallScale, options.largeScale]) {
        let fixtureDir: string;
        let meta: Record<string, string>;
        if ((axis === 'verdicts-read' || axis === 'verdicts-history') && verdictCache.has(scale)) {
          const cached = verdictCache.get(scale)!;
          fixtureDir = cached.dir;
          meta = cached.meta;
        } else {
          fixtureDir = join(root, `${axis}-${scale}`);
          mkdirSync(fixtureDir, { recursive: true });
          meta = await buildFixture(axis, fixtureDir, git, scale, pathCount);
          if (axis === 'verdicts-read' || axis === 'verdicts-history') {
            verdictCache.set(scale, { dir: fixtureDir, meta });
          }
        }
        const runDir = join(root, `run-${axis}-${scale}`);
        mkdirSync(runDir, { recursive: true });
        measurements.push(measureInChild({ axis, fixtureDir, git, meta }, runDir));
      }
      reports.push(
        evaluateAxis(
          axis,
          options.smallScale,
          options.largeScale,
          measurements[0]!,
          measurements[1]!,
        ),
      );
    }
    const report = buildReport(options.smallScale, options.largeScale, reports);
    if (options.outDir) {
      mkdirSync(options.outDir, { recursive: true });
      writeFileSync(join(options.outDir, 'age-probe.json'), JSON.stringify(report, null, 2) + '\n');
      writeFileSync(join(options.outDir, 'age-probe.md'), formatMarkdown(report));
    }
    return report;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseProbeArgs(process.argv.slice(2));
  const report = await runAgeProbe(options);
  process.stdout.write(formatMarkdown(report));
  process.exit(report.passed ? 0 : 1);
}
