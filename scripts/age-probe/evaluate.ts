/** Pure evaluator and report formatter for V1.278 age-probe results. */
import {
  AXIS_RULES,
  GROWTH_METRICS,
  type AgeProbeReport,
  type AxisName,
  type AxisReport,
  type FailingAxis,
  type Measurement,
  type MetricCheck,
} from './types.ts';

function rawRatio(small: number, large: number): number {
  if (small === 0) return large === 0 ? 1 : Number.POSITIVE_INFINITY;
  return large / small;
}

function roundForDisplay(value: number, places = 2): number {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function withinGrowthCap(small: number, large: number, maxGrowthRatio: number): boolean {
  if (small === 0) return large === 0;
  // Compare exact scaled products for finite limits to avoid rounding 250 -> 301 down to 1.20.
  const scale = 1000;
  const scaledLimit = Math.round(maxGrowthRatio * scale);
  if (Math.abs(scaledLimit / scale - maxGrowthRatio) < 1e-12) {
    return large * scale <= small * scaledLimit;
  }
  return large <= small * maxGrowthRatio;
}

export function evaluateAxis(
  axis: AxisName,
  smallScale: number,
  largeScale: number,
  small: Measurement,
  large: Measurement,
): AxisReport {
  const rule = AXIS_RULES[axis];
  const checks: MetricCheck[] = [];
  if (rule.kind === 'per-thousand-ms') {
    const rawLargePer1k = largeScale === 0 ? 0 : (large.wallMs * 1000) / largeScale;
    const rawSmallPer1k = smallScale === 0 ? 0 : (small.wallMs * 1000) / smallScale;
    // Compare unrounded quantities: 2500.2 ms / 5000 fails <= 500 ms / 1k; 2500 ms passes.
    const passed =
      largeScale === 0 ? true : large.wallMs * 1000 <= rule.maxMsPerThousand * largeScale;
    checks.push({
      metric: 'wallMsPer1000',
      small: roundForDisplay(rawSmallPer1k, 1),
      large: roundForDisplay(rawLargePer1k, 1),
      ratio: null,
      limit: rule.maxMsPerThousand,
      passed,
    });
  } else {
    for (const metric of GROWTH_METRICS) {
      const smallValue = small[metric];
      const largeValue = large[metric];
      const exactRatio = rawRatio(smallValue, largeValue);
      checks.push({
        metric,
        small: smallValue,
        large: largeValue,
        ratio: roundForDisplay(exactRatio, 2),
        limit: rule.maxGrowthRatio,
        passed: withinGrowthCap(smallValue, largeValue, rule.maxGrowthRatio),
      });
    }
  }
  return {
    axis,
    rule,
    smallScale,
    largeScale,
    small,
    large,
    checks,
    passed: checks.every((check) => check.passed),
  };
}

export function buildReport(
  smallScale: number,
  largeScale: number,
  axes: readonly AxisReport[],
  now = new Date(),
): AgeProbeReport {
  const failing: FailingAxis[] = axes
    .filter((entry) => !entry.passed)
    .map((entry) => ({
      axis: entry.axis,
      metrics: entry.checks.filter((check) => !check.passed),
    }));
  return {
    generatedAt: now.toISOString(),
    platform: process.platform,
    nodeVersion: process.version,
    smallScale,
    largeScale,
    passed: failing.length === 0,
    axes,
    failing,
  };
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function formatRatio(value: number | null): string {
  if (value === null) return '-';
  if (!Number.isFinite(value)) return 'inf';
  return `${value.toFixed(2)}x`;
}

export function formatMarkdown(report: AgeProbeReport): string {
  const lines: string[] = [
    `# Temrax Age Probe (${report.smallScale} vs ${report.largeScale})`,
    '',
    `- Status: **${report.passed ? 'GREEN' : 'RED'}** (${report.failing.length} of ${report.axes.length} axes over target)`,
    `- Host: \`${report.platform}\`, Node \`${report.nodeVersion}\`, generated \`${report.generatedAt}\``,
    '',
    '| Axis | Status | Rule | Starts (small→large) | Bytes (small→large) | Decoded (small→large) | Peak RSS MB | Wall ms |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const entry of report.axes) {
    const ruleText =
      entry.rule.kind === 'per-thousand-ms'
        ? `<= ${entry.rule.maxMsPerThousand} ms / 1k`
        : `<= ${Math.round((entry.rule.maxGrowthRatio - 1) * 100)}% growth`;
    lines.push(
      `| \`${entry.axis}\` | ${entry.passed ? 'PASS' : 'FAIL'} | ${ruleText} | ` +
        `${entry.small.starts} → ${entry.large.starts} (${formatRatio(rawRatio(entry.small.starts, entry.large.starts))}) | ` +
        `${formatBytes(entry.small.bytes)} → ${formatBytes(entry.large.bytes)} (${formatRatio(rawRatio(entry.small.bytes, entry.large.bytes))}) | ` +
        `${entry.small.decodedEntries} → ${entry.large.decodedEntries} (${formatRatio(rawRatio(entry.small.decodedEntries, entry.large.decodedEntries))}) | ` +
        `${roundForDisplay(entry.small.peakRssMB, 1)} → ${roundForDisplay(entry.large.peakRssMB, 1)} | ` +
        `${Math.round(entry.small.wallMs)} → ${Math.round(entry.large.wallMs)} |`,
    );
  }
  lines.push('');
  if (report.failing.length === 0) {
    lines.push('## Failing axes', '', 'None.');
  } else {
    lines.push('## Failing axes (red list)', '');
    for (const item of report.failing) {
      const reasons = item.metrics.map((check) => {
        if (check.metric === 'wallMsPer1000') {
          return `wallMsPer1000=${check.large} ms (limit <= ${check.limit} ms)`;
        }
        const fmt = (value: number) =>
          check.metric === 'peakRssMB' || check.metric === 'wallMs'
            ? roundForDisplay(value, 1)
            : value;
        return `${check.metric}: ${fmt(check.small)} -> ${fmt(check.large)} (${formatRatio(check.ratio)}, limit <= ${check.limit.toFixed(2)}x)`;
      });
      lines.push(`- **${item.axis}**: ${reasons.join('; ')}`);
    }
  }
  return lines.join('\n') + '\n';
}
