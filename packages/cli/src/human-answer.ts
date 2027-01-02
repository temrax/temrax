// Readable multi-line stdout answers for interactive human terminals on `deliver` and `verify`.
// Programs, pipes, CI, and client-driven sessions bypass this formatter and keep exact JSON bytes.
import { isCiEnvironment } from '@temrax/router';
import { startedByClient } from '@temrax/telemetry';
import type { Host } from './host.ts';

const HUMAN_VERIFY_OPERATIONS = new Set(['run', 'check', 'plan', 'approve', 'recheck', 'confirm']);
const MAX_ITEMS = 5;
const MAX_REPORTS = 3;
const MAX_PROBLEMS = 2;
const MAX_REASON_CHARS = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clean(value: unknown): string {
  if (typeof value !== 'string') return '';
  // Strip ANSI CSI sequences and ASCII control characters before printing to a human terminal.
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(clean).filter((item) => item.length > 0);
}

/** Removes references to unprinted JSON fields when rendering hints for a human terminal. */
function humanHint(value: unknown): string {
  return clean(value)
    .replace(/\s*See "[^"]+" in the JSON output\./gu, '')
    .replace(/\s*\(see "problems"\)/gu, '')
    .replace(/;\s*its name stands under "failures"/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * True only when a human sits directly at an interactive terminal (stdin, stdout, stderr all TTYs),
 * outside CI and outside agent clients, running `deliver` or a user-facing `verify` subcommand.
 */
export function isHumanAnswerTarget(
  host: Host,
  command: string | undefined,
  rest: readonly string[],
): boolean {
  const targeted =
    command === 'deliver' || (command === 'verify' && HUMAN_VERIFY_OPERATIONS.has(rest[0] ?? ''));
  if (!targeted) return false;
  if (host.stdoutTty !== true || !host.terminal?.()) return false;
  const env = host.environment;
  if (
    isCiEnvironment(env) ||
    startedByClient(env) ||
    Boolean(env.CODEX_SANDBOX) ||
    env.TEMRAX_BACKGROUND_OBSERVE === '1'
  )
    return false;
  return true;
}

function headline(data: Record<string, unknown>): string {
  const message = clean(data.message);
  if (message) return message;
  const command = clean(data.command) || 'temrax';
  const operation = command === 'verify' ? clean(data.operation) : '';
  const subject = operation ? `${command} ${operation}` : command;
  const refusal = clean(data.refusal);
  if (refusal) return `${subject} refused (${refusal}).`;
  const failure = clean(data.failure);
  if (failure) {
    const code = clean(data.code);
    return `${subject} failed (${code ? `${failure}: ${code}` : failure}).`;
  }
  const outcome = clean(data.outcome) || 'finished';
  const reason = clean(data.reason);
  const stage = clean(data.stage);
  const detail = [reason, stage && stage !== reason ? stage : ''].filter(Boolean).join(', ');
  return detail ? `${subject}: ${outcome} (${detail}).` : `${subject}: ${outcome}.`;
}

function formatReasonLines(reasons: unknown, indent: string): string[] {
  if (!Array.isArray(reasons)) return [];
  const lines: string[] = [];
  for (const item of reasons.slice(0, MAX_ITEMS)) {
    if (!isRecord(item)) continue;
    const name = clean(item.name);
    const rawReason = clean(item.reason);
    if (!rawReason) continue;
    const reason =
      rawReason.length > MAX_REASON_CHARS
        ? `${rawReason.slice(0, MAX_REASON_CHARS - 1)}…`
        : rawReason;
    lines.push(name ? `${indent}${name}: ${reason}` : `${indent}${reason}`);
  }
  return lines;
}

function formatCommands(commands: unknown): {
  readonly lines: string[];
  readonly reports: string[];
} {
  if (!Array.isArray(commands)) return { lines: [], reports: [] };
  const lines: string[] = [];
  const reports: string[] = [];
  for (const item of commands) {
    if (!isRecord(item)) continue;
    const name = clean(item.name);
    const status = clean(item.status);
    if (!name || !status) continue;
    const cases = isRecord(item.cases) ? item.cases : null;
    const passed = typeof cases?.passed === 'number' ? cases.passed : null;
    const failedCount = typeof cases?.failed === 'number' ? cases.failed : null;
    const skipped = typeof cases?.skipped === 'number' ? cases.skipped : 0;
    const total =
      typeof cases?.total === 'number'
        ? cases.total
        : passed !== null && failedCount !== null
          ? passed + failedCount + skipped
          : null;
    const counts =
      total !== null && passed !== null
        ? failedCount && failedCount > 0
          ? ` (${passed}/${total} passed, ${failedCount} failed)`
          : ` (${passed}/${total} passed)`
        : '';
    const notRunReason = status !== 'passed' && !counts ? clean(item.reason) : '';
    const detail = counts || (notRunReason ? ` (${notRunReason})` : '');
    const ms = typeof item.durationMs === 'number' ? `, ${Math.round(item.durationMs)} ms` : '';
    lines.push(`  ${status.padEnd(7)} ${name}${detail}${ms}`);

    const failed = stringArray(item.failed);
    if (failed.length > 0) {
      const shown = failed.slice(0, MAX_ITEMS).join(', ');
      const more = failed.length > MAX_ITEMS ? ` (+${failed.length - MAX_ITEMS} more)` : '';
      lines.push(`    Failed: ${shown}${more}`);
    }
    lines.push(...formatReasonLines(item.reasons, '    '));
    for (const problem of stringArray(item.problems).slice(0, MAX_PROBLEMS)) {
      lines.push(`    ${problem}`);
    }
    const hint = humanHint(item.hint);
    if (hint) lines.push(`    Next: ${hint}`);
    const output = clean(item.output);
    if (output) reports.push(output);
    for (const loc of stringArray(item.reports)) reports.push(loc);
  }
  return { lines, reports };
}

function formatPlan(data: Record<string, unknown>): string[] {
  const lines: string[] = [];
  if (isRecord(data.plan)) {
    const selection = clean(data.plan.selection);
    const groups = Array.isArray(data.plan.groups)
      ? data.plan.groups.flatMap((entry) => {
          if (!isRecord(entry)) return [];
          const group = clean(entry.group);
          if (!group) return [];
          const steps = typeof entry.steps === 'number' ? entry.steps : null;
          const mandatory = clean(entry.mandatory);
          const parts = [
            steps !== null ? `${steps} ${steps === 1 ? 'step' : 'steps'}` : '',
            mandatory ? `mandatory: ${mandatory}` : '',
          ].filter(Boolean);
          return [parts.length > 0 ? `${group} (${parts.join(', ')})` : group];
        })
      : [];
    const shown = groups.slice(0, MAX_ITEMS).join(', ');
    const more = groups.length > MAX_ITEMS ? ` (+${groups.length - MAX_ITEMS} more)` : '';
    const groupText = shown ? `${shown}${more}` : 'no groups';
    lines.push(selection ? `Plan: ${selection} — ${groupText}` : `Plan: ${groupText}`);
  }
  if (isRecord(data.inventory) && typeof data.inventory.total === 'number') {
    const total = data.inventory.total;
    const notListable =
      typeof data.inventory.notListable === 'number' && data.inventory.notListable > 0
        ? `, ${data.inventory.notListable} not listable`
        : '';
    lines.push(`Tests: ${total} ${total === 1 ? 'case' : 'cases'} listed${notListable}`);
  }
  const scaffold = clean(data.scaffold);
  if (scaffold) lines.push(`Scaffold: ${scaffold}`);
  return lines;
}

function formatFailures(failures: unknown): {
  readonly lines: string[];
  readonly reports: string[];
} {
  if (!Array.isArray(failures)) return { lines: [], reports: [] };
  const lines: string[] = [];
  const reports: string[] = [];
  for (const entry of failures) {
    if (!isRecord(entry)) continue;
    const step = clean(entry.step);
    const failed = stringArray(entry.failed);
    if (failed.length > 0) {
      const shown = failed.slice(0, MAX_ITEMS).join(', ');
      const more = failed.length > MAX_ITEMS ? ` (+${failed.length - MAX_ITEMS} more)` : '';
      lines.push(step ? `Failed (${step}): ${shown}${more}` : `Failed: ${shown}${more}`);
    } else if (step) {
      lines.push(`Failed step: ${step}`);
    }
    lines.push(...formatReasonLines(entry.reasons, '  '));
    for (const problem of stringArray(entry.problems).slice(0, MAX_PROBLEMS)) {
      lines.push(`  ${problem}`);
    }
    for (const key of ['output', 'details'] as const) {
      const loc = clean(entry[key]);
      if (loc) reports.push(loc);
    }
    for (const loc of stringArray(entry.reports)) reports.push(loc);
  }
  return { lines, reports };
}

function formatOpenCriteria(proof: unknown): string | null {
  if (!isRecord(proof) || !Array.isArray(proof.criteria)) return null;
  const open: string[] = [];
  for (const item of proof.criteria) {
    if (!isRecord(item)) continue;
    const id = clean(item.id);
    const state = clean(item.state);
    if (id && state && state !== 'proven') open.push(`${id} (${state})`);
  }
  if (open.length === 0) return null;
  const shown = open.slice(0, MAX_ITEMS).join(', ');
  const more = open.length > MAX_ITEMS ? ` (+${open.length - MAX_ITEMS} more)` : '';
  return `Criteria: ${shown}${more}`;
}

/** Formats one `deliver` or `verify` JSON answer line into readable plain lines for a human terminal. */
export function formatHumanAnswer(rawLine: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return rawLine;
  }
  if (!isRecord(parsed)) return rawLine;

  const lines: string[] = [headline(parsed)];
  const extraReports: string[] = [];
  if (parsed.command === 'verify' && parsed.operation === 'check') {
    const formatted = formatCommands(parsed.commands);
    lines.push(...formatted.lines);
    extraReports.push(...formatted.reports);
  } else if (parsed.command === 'verify' && parsed.plan !== undefined) {
    lines.push(...formatPlan(parsed));
  }

  const { lines: failureLines, reports: failureReports } = formatFailures(parsed.failures);
  lines.push(...failureLines);

  const openCriteria = formatOpenCriteria(parsed.proof);
  if (openCriteria) lines.push(openCriteria);

  const hint = humanHint(parsed.hint);
  if (hint && hint !== lines[0]) lines.push(`Next: ${hint}`);

  if (isRecord(parsed.next)) {
    const note = humanHint(parsed.next.note);
    const merge = humanHint(parsed.next.merge);
    if (note && note !== hint) lines.push(`Next: ${note}`);
    else if (merge && merge !== hint) lines.push(`Next: ${merge}`);
  } else {
    const nextText = humanHint(parsed.next);
    if (nextText && nextText !== hint) lines.push(`Next: ${nextText}`);
  }

  const place = clean(parsed.place);
  if (place && !lines[0]!.includes(place)) lines.push(`Place: ${place}`);

  const reportWhere = isRecord(parsed.report) ? clean(parsed.report.where) : '';
  const uniqueReports = [
    ...new Set([reportWhere, ...extraReports, ...failureReports].filter(Boolean)),
  ];
  for (const loc of uniqueReports.slice(0, MAX_REPORTS)) lines.push(`Report: ${loc}`);
  if (uniqueReports.length > MAX_REPORTS)
    lines.push(`Report: (+${uniqueReports.length - MAX_REPORTS} more)`);

  if (parsed.command === 'verify') {
    const green = clean(parsed.green);
    if (green) lines.push(`Green: ${green}`);
    const approval = clean(parsed.approval);
    if (approval) lines.push(`Approval: ${approval}`);
  }

  return lines.join('\n');
}
