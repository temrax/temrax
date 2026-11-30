// gitleaks (class Z0) with its default rules. Output is redacted and only rule id, file and line
// leave this module.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { HookBlocked, runProcess } from './process.ts';
import type { Finding } from './search-list.ts';

const FINDINGS_EXIT_CODE = 42;

interface GitleaksReportEntry {
  readonly RuleID?: string;
  readonly File?: string;
  readonly StartLine?: number;
  readonly Commit?: string;
}

/** Blocks unless gitleaks runs; every hook command needs it, also one that scans nothing. */
export function requireGitleaks(): void {
  const result = runProcess('gitleaks', ['version']);
  if (result.status !== 0)
    throw new HookBlocked(`gitleaks failed to start (exit ${result.status})`);
}

function readReport(file: string): GitleaksReportEntry[] {
  let entries: unknown;
  try {
    entries = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new HookBlocked('gitleaks found something, but its report is unreadable');
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new HookBlocked('gitleaks found something, but its report is empty');
  }
  return entries as GitleaksReportEntry[];
}

function toFinding(entry: GitleaksReportEntry, place: string, name?: string): Finding {
  const commit = entry.Commit ? ` @${entry.Commit.slice(0, 12)}` : '';
  return {
    list: 'gitleaks',
    rule: `rule ${entry.RuleID ?? 'unknown'}`,
    ruleClass: 'Z0',
    place: `${place}${commit}`,
    name: name ?? entry.File,
    line: entry.StartLine,
  };
}

function runGitleaks(
  args: readonly string[],
  input: string | Buffer | undefined,
  cwd?: string,
): GitleaksReportEntry[] {
  const folder = mkdtempSync(path.join(tmpdir(), 'temrax-gitleaks-'));
  const reportFile = path.join(folder, 'report.json');
  try {
    const result = runProcess(
      'gitleaks',
      [
        ...args,
        '--no-banner',
        '--redact',
        '--log-level',
        'error',
        '--exit-code',
        String(FINDINGS_EXIT_CODE),
        '--report-format',
        'json',
        '--report-path',
        reportFile,
      ],
      input,
      cwd,
    );
    if (result.status === 0) return [];
    if (result.status !== FINDINGS_EXIT_CODE) {
      throw new HookBlocked(`gitleaks failed (exit ${result.status})`);
    }
    return readReport(reportFile);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Scans one text or blob given on standard input. */
export function scanWithGitleaks(
  content: string | Buffer,
  place: string,
  name?: string,
): Finding[] {
  return runGitleaks(['stdin'], content).map((entry) => toFinding(entry, place, name));
}

/** Scans the staged changes of the repository at `cwd`. */
export function scanStagedWithGitleaks(cwd?: string): Finding[] {
  return runGitleaks(['git', '--pre-commit', '--staged', '.'], undefined, cwd).map((entry) =>
    toFinding(entry, 'staged file'),
  );
}

/** Scans the commits selected by a `git log` range. */
export function scanCommitsWithGitleaks(logOptions: readonly string[], cwd?: string): Finding[] {
  return runGitleaks(['git', `--log-opts=${logOptions.join(' ')}`, '.'], undefined, cwd).map(
    (entry) => toFinding(entry, 'commit'),
  );
}
