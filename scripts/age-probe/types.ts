/** Required delivery paths. The older history diagnostics remain available via --axes. */
export const REQUIRED_AXES = ['decisions', 'runs-known', 'runs-unknown', 'jobs', 'reuse'] as const;
export const ALL_AXES = [...REQUIRED_AXES, 'verdicts-read', 'verdicts-history', 'commits'] as const;
export type AxisName = (typeof ALL_AXES)[number];
export const PHASES = ['cold', 'warm'] as const;
export type Phase = (typeof PHASES)[number];
export const REPETITIONS = 5;

export interface CommandStats {
  readonly count: number;
  readonly ms: number;
  readonly stdoutBytes: number;
}

export interface Measurement {
  readonly starts: number;
  readonly gitStarts: number;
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

export type Sample = Readonly<Record<Phase, Measurement>>;
export type Median = Pick<
  Measurement,
  'starts' | 'gitStarts' | 'wallMs' | 'bytes' | 'decodedEntries' | 'peakRssMB'
>;

export interface AxisReport {
  readonly axis: AxisName;
  readonly phase: Phase;
  readonly small: Median;
  readonly large: Median;
  readonly failures: readonly string[];
}

export interface AgeProbeReport {
  readonly generatedAt: string;
  readonly platform: NodeJS.Platform;
  readonly nodeVersion: string;
  readonly smallScale: number;
  readonly largeScale: number;
  readonly passed: boolean;
  readonly axes: readonly AxisReport[];
  readonly failing: readonly string[];
  readonly samples: Partial<Record<AxisName, { small: Sample[]; large: Sample[] }>>;
}

export interface WorkerPayload {
  readonly axis: AxisName;
  readonly repetition: number;
  readonly git: string;
  readonly meta: Readonly<Record<string, string>>;
}
