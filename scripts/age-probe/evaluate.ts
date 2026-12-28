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

function ratioOf(small: number, large: number): number {
  if (small === 0) return large === 0 ? 1 : Number.POSITIVE_INFINITY;
  return Math.round((large / small) * 100) / 100;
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
    const msPerThousand =
      largeScale === 0 ? 0 : Math.round((large.wallMs / (largeScale / 1000)) * 10) / 10;
    const smallPerThousand =
      smallScale === 0 ? 0 : Math.round((small.wallMs / (smallScale / 1000)) * 10) / 10;
    checks.push({
      metric: 'wallMsPer1000',
      small: smallPerThousand,
      large: msPerThousand,
      ratio: null,
      limit: rule.maxMsPerThousand,
      passed: msPerThousand <= rule.maxMsPerThousand,
    });
  } else {
    for (const metric of GROWTH_METRICS) {
      const smallValue = small[metric];
      const largeValue = large[metric];
      const ratio = ratioOf(smallValue, largeValue);
      checks.push({
        metric,
        small: smallValue,
        large: largeValue,
        ratio,
        limit: rule.maxGrowthRatio,
        passed: ratio <= rule.maxGrowthRatio,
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
        `${entry.small.starts} → ${entry.large.starts} (${formatRatio(ratioOf(entry.small.starts, entry.large.starts))}) | ` +
        `${formatBytes(entry.small.bytes)} → ${formatBytes(entry.large.bytes)} (${formatRatio(ratioOf(entry.small.bytes, entry.large.bytes))}) | ` +
        `${entry.small.decodedEntries} → ${entry.large.decodedEntries} (${formatRatio(ratioOf(entry.small.decodedEntries, entry.large.decodedEntries))}) | ` +
        `${entry.small.peakRssMB} → ${entry.large.peakRssMB} | ` +
        `${entry.small.wallMs} → ${entry.large.wallMs} |`,
    );
  }
  lines.push('');
  if (report.failing.length === 0) {
    lines.push('## Failing axes', '', 'None.');
  } else {
    lines.push('## Failing axes (red list)', '');
    for (const item of report.failing) {
      const reasons = item.metrics.map((check) =>
        check.metric === 'wallMsPer1000'
          ? `wallMsPer1000=${check.large} ms (limit <= ${check.limit} ms)`
          : `${check.metric}: ${check.small} -> ${check.large} (${formatRatio(check.ratio)}, limit <= ${check.limit.toFixed(2)}x)`,
      );
      lines.push(`- **${item.axis}**: ${reasons.join('; ')}`);
    }
  }
  return lines.join('\n') + '\n';
}
