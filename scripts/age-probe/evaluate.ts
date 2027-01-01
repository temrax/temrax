import {
  PHASES,
  REPETITIONS,
  REQUIRED_AXES,
  ALL_AXES,
  type AgeProbeReport,
  type AxisName,
  type AxisReport,
  type Median,
  type Phase,
  type Sample,
} from './types.ts';

const MS_PER_THOUSAND = 500;

function median(samples: readonly Sample[], phase: Phase): Median {
  if (samples.length !== REPETITIONS) throw new Error(`expected ${REPETITIONS} runs`);
  function middle(metric: keyof Median) {
    const values = samples.map((sample) => sample[phase]?.[metric]);
    if (values.some((value) => !Number.isFinite(value) || value < 0))
      throw new Error(`invalid ${metric}`);
    return values.sort((a, b) => a - b)[Math.floor(REPETITIONS / 2)]!;
  }
  return {
    starts: middle('starts'),
    gitStarts: middle('gitStarts'),
    wallMs: middle('wallMs'),
    bytes: middle('bytes'),
    decodedEntries: middle('decodedEntries'),
    peakRssMB: middle('peakRssMB'),
  };
}

export function evaluateAxis(
  axis: AxisName,
  phase: Phase,
  smallScale: number,
  largeScale: number,
  small: Median,
  large: Median,
): AxisReport {
  const failures: string[] = [];
  const budget = ((largeScale - smallScale) * MS_PER_THOUSAND) / 1000;
  const extra = large.wallMs - small.wallMs;
  if (extra > budget) failures.push(`wall +${extra} ms exceeds ${budget} ms`);
  // Integer products preserve the exact boundary, including a zero baseline.
  if (large.starts * 5 > small.starts * 6)
    failures.push(`starts ${small.starts} → ${large.starts} exceed +20%`);
  return { axis, phase, small, large, failures };
}

export function buildReport(
  smallScale: number,
  largeScale: number,
  samples: AgeProbeReport['samples'],
  errors: Partial<Record<AxisName, string>> = {},
): AgeProbeReport {
  const failing: string[] = [];
  const axes: AxisReport[] = [];
  for (const axis of ALL_AXES) {
    const pair = samples[axis];
    if (errors[axis] || !pair) {
      if (errors[axis] || REQUIRED_AXES.some((name) => name === axis))
        failing.push(`${axis} — ${errors[axis] ?? 'missing row'}`);
      continue;
    }
    for (const phase of PHASES) {
      try {
        const row = evaluateAxis(
          axis,
          phase,
          smallScale,
          largeScale,
          median(pair.small, phase),
          median(pair.large, phase),
        );
        axes.push(row);
        for (const reason of row.failures) failing.push(`${axis} ${phase} — ${reason}`);
      } catch (error) {
        failing.push(`${axis} ${phase} — ${String(error)}`);
      }
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    nodeVersion: process.version,
    smallScale,
    largeScale,
    passed: failing.length === 0,
    axes,
    failing,
    samples,
  };
}

export function formatMarkdown(report: AgeProbeReport): string {
  const lines = [
    `# Temrax Age Probe (${report.smallScale} vs ${report.largeScale})`,
    '',
    `**${report.passed ? 'GREEN' : 'RED'}** on ${report.platform}, Node ${report.nodeVersion}, ${report.generatedAt}`,
    '',
    `Median of ${REPETITIONS} runs per column. Cold starts a fresh worker, warm repeats in that worker. OS caches are retained.`,
    `Limits are +${MS_PER_THOUSAND} ms per 1,000 additional entries and +20% process starts. Git starts are included.`,
    'Decoded counts JSON objects and text reads. Peak RSS is the worker high-water mark.',
    '',
    '| Axis | Run | Status | Wall ms | Extra ms | Starts | Git starts | Bytes | Decoded | Peak RSS MiB |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const { axis, phase, small, large, failures } of report.axes) {
    const pair = (metric: keyof Median, digits = 0) =>
      `${small[metric].toFixed(digits)} → ${large[metric].toFixed(digits)}`;
    lines.push(
      `| ${axis} | ${phase} | ${failures.length ? 'FAIL' : 'PASS'} | ${pair('wallMs', 2)} | ${(large.wallMs - small.wallMs).toFixed(2)} | ${pair('starts')} | ${pair('gitStarts')} | ${pair('bytes')} | ${pair('decodedEntries')} | ${pair('peakRssMB', 1)} |`,
    );
  }
  lines.push('', '## Failing rows', '', ...report.failing.map((item) => '- ' + item));
  if (!report.failing.length) lines.push('None.');
  return lines.join('\n') + '\n';
}
