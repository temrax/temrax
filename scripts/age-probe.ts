import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildReport, formatMarkdown } from './age-probe/evaluate.ts';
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
  REQUIRED_AXES,
  REPETITIONS,
  type AgeProbeReport,
  type AxisName,
  type Sample,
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
  let axes: readonly AxisName[] = REQUIRED_AXES;
  let outDir: string | null = null;
  let verdictPathCount: number | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--scales') {
      const value = argv[++i];
      const parts = (value ?? '').split(',').map((part) => Number(part.trim()));
      if (parts.length !== 2 || parts.some((n) => !Number.isSafeInteger(n) || n < 1)) {
        throw new Error(`Invalid --scales value: ${value ?? ''}`);
      }
      smallScale = parts[0]!;
      largeScale = parts[1]!;
      if (largeScale <= smallScale) throw new Error('Invalid --scales order');
    } else if (arg === '--axes') {
      const value = argv[++i] ?? '';
      const chosen = value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      if (
        chosen.length === 0 ||
        new Set(chosen).size !== chosen.length ||
        chosen.some((name) => !ALL_AXES.some((axis) => axis === name))
      ) {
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

export function measureInChild(payload: WorkerPayload, workDir: string): Sample {
  const payloadFile = join(workDir, 'payload.json');
  const outFile = join(workDir, payload.axis + '-' + payload.repetition + '.json');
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
  return JSON.parse(readFileSync(outFile, 'utf8')) as Sample;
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
    case 'runs-known':
    case 'reuse':
    case 'runs-unknown':
      return buildRunsFixture(dir, git, count, axis === 'runs-unknown' ? 'unknown' : 'known');
    case 'jobs':
      return buildJobsFixture(dir, git, count);
    case 'commits':
      return buildCommitsFixture(dir, git, count);
  }
}

function firstCause(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    const tool = (error as NodeJS.ErrnoException).syscall?.match(/^spawn(?:Sync)? (.+)$/u)?.[1];
    return tool ? `${basename(tool)}: ${error.code}` : error.code;
  }
  const message = error instanceof Error ? error.message : String(error);
  // Node prints the source location before an uncaught worker error. Git prints the command first.
  const line =
    message.match(/^(?:\w*Error|fatal): .+$/mu)?.[0] ?? message.trim().split(/\r?\n/u)[0];
  return (line || 'Unknown failure')
    .replace(/(?:[A-Za-z]:[\\/]|\/)[^"']*/gu, '[path]')
    .slice(0, 300);
}

export async function runAgeProbe(
  options: ProbeOptions,
  createFixture = buildFixture,
  measure = measureInChild,
): Promise<AgeProbeReport> {
  const git = resolveGitExecutable();
  const pathCount = options.verdictPathCount ?? 400;
  const root = mkdtempSync(join(tmpdir(), 'temrax-age-probe-'));
  const samples: AgeProbeReport['samples'] = {};
  const errors: Partial<Record<AxisName, string>> = {};
  try {
    for (const axis of options.axes) {
      try {
        const pair = { small: [] as Sample[], large: [] as Sample[] };
        for (const size of ['small', 'large'] as const) {
          const scale = size === 'small' ? options.smallScale : options.largeScale;
          const dir = join(root, axis + '-' + scale);
          mkdirSync(dir);
          const meta = await createFixture(axis, dir, git, scale, pathCount);
          const runDir = join(root, 'run-' + axis + '-' + scale);
          mkdirSync(runDir);
          for (let repetition = 0; repetition < REPETITIONS; repetition++) {
            pair[size].push(measure({ axis, git, meta, repetition }, runDir));
          }
        }
        samples[axis] = pair;
      } catch (error) {
        console.error(axis, error);
        errors[axis] = firstCause(error);
      }
    }
    const report = buildReport(options.smallScale, options.largeScale, samples, errors);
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
