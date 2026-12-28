/** Shared types and acceptance rules for the V1.278 nightly age probe. */

export type AxisName =
  'verdicts-read' | 'verdicts-history' | 'decisions' | 'runs' | 'jobs' | 'commits';

export const ALL_AXES: readonly AxisName[] = [
  'verdicts-read',
  'verdicts-history',
  'decisions',
  'runs',
  'jobs',
  'commits',
];

export type AxisRule =
  | { readonly kind: 'growth-cap'; readonly maxGrowthRatio: number }
  | { readonly kind: 'per-thousand-ms'; readonly maxMsPerThousand: number };

export const AXIS_RULES: Readonly<Record<AxisName, AxisRule>> = {
  // Only full verdict reads carry the 0.5 s per 1,000 entries exception (plan §6, row 1).
  'verdicts-read': { kind: 'per-thousand-ms', maxMsPerThousand: 500 },
  'verdicts-history': { kind: 'growth-cap', maxGrowthRatio: 1.2 },
  decisions: { kind: 'growth-cap', maxGrowthRatio: 1.2 },
  runs: { kind: 'growth-cap', maxGrowthRatio: 1.2 },
  jobs: { kind: 'growth-cap', maxGrowthRatio: 1.2 },
  commits: { kind: 'growth-cap', maxGrowthRatio: 1.2 },
};

export interface CommandStats {
  readonly count: number;
  readonly ms: number;
  readonly stdoutBytes: number;
}

export interface Measurement {
  readonly starts: number;
  readonly byCommand: Readonly<Record<string, CommandStats>>;
  readonly bytes: number;
  readonly childStdoutBytes: number;
  readonly fsReadBytes: number;
  readonly decodedEntries: number;
  readonly jsonParses: number;
  readonly fsTextReads: number;
  readonly peakRssMB: number;
  readonly wallMs: number;
}

export type GrowthMetric = 'starts' | 'bytes' | 'decodedEntries' | 'peakRssMB' | 'wallMs';

export const GROWTH_METRICS: readonly GrowthMetric[] = [
  'starts',
  'bytes',
  'decodedEntries',
  'peakRssMB',
  'wallMs',
];

export interface MetricCheck {
  readonly metric: GrowthMetric | 'wallMsPer1000';
  readonly small: number;
  readonly large: number;
  readonly ratio: number | null;
  readonly limit: number;
  readonly passed: boolean;
}

export interface AxisReport {
  readonly axis: AxisName;
  readonly rule: AxisRule;
  readonly smallScale: number;
  readonly largeScale: number;
  readonly small: Measurement;
  readonly large: Measurement;
  readonly checks: readonly MetricCheck[];
  readonly passed: boolean;
}

export interface FailingAxis {
  readonly axis: AxisName;
  readonly metrics: readonly MetricCheck[];
}

export interface AgeProbeReport {
  readonly generatedAt: string;
  readonly platform: NodeJS.Platform;
  readonly nodeVersion: string;
  readonly smallScale: number;
  readonly largeScale: number;
  readonly passed: boolean;
  readonly axes: readonly AxisReport[];
  readonly failing: readonly FailingAxis[];
}

export interface WorkerPayload {
  readonly axis: AxisName;
  readonly fixtureDir: string;
  readonly git: string;
  readonly meta: Readonly<Record<string, string>>;
}
