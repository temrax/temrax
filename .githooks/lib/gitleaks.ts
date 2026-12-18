// gitleaks (class Z0) with its default rules. Output is redacted and only rule id, file and line
// leave this module.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { gitText, HookBlocked, runProcess } from './process.ts';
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

// Gitleaks also reads the source folder's ignore file even with an explicit
// ignore path. Scan from an empty directory with the same Git tree and index.
function scannerGit(cwd?: string) {
  const value = (...args: string[]) => gitText(['rev-parse', ...args], cwd).replace(/\r?\n$/u, '');
  return {
    GIT_DIR: value('--absolute-git-dir'),
    GIT_WORK_TREE: value('--show-toplevel'),
    GIT_INDEX_FILE: value('--path-format=absolute', '--git-path', 'index'),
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
    const config = path.join(folder, 'scanner.toml');
    const ignore = path.join(folder, '.gitleaksignore');
    writeFileSync(config, '[extend]\nuseDefault = true\n');
    writeFileSync(ignore, '');
    const result = runProcess(
      'gitleaks',
      [
        ...args,
        '--config',
        config,
        '--gitleaks-ignore-path',
        ignore,
        '--no-banner',
        '--redact',
        // An inline allow marker in the scanned text must not silence a finding.
        '--ignore-gitleaks-allow',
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
      folder,
      args[0] === 'git' ? scannerGit(cwd) : undefined,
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

interface BatchItem {
  readonly content: string | Buffer;
  readonly place: string;
  readonly name: string | undefined;
}

/**
 * Collects texts and blobs and scans them with one gitleaks run, each item as a file of its own, so
 * a finding still points at its item. Starting gitleaks once per item is what makes hooks slow.
 */
export class GitleaksBatch {
  private readonly items: BatchItem[] = [];

  add(content: string | Buffer, place: string, name?: string): void {
    this.items.push({ content, place, name });
  }

  scan(): Finding[] {
    if (this.items.length === 0) return [];
    const folder = mkdtempSync(path.join(tmpdir(), 'temrax-gitleaks-items-'));
    try {
      this.items.forEach((item, index) => writeFileSync(itemFile(folder, index), item.content));
      return runGitleaks(['dir', folder], undefined).map((entry) => {
        const item = this.items[itemIndex(entry.File)];
        if (!item) throw new HookBlocked('gitleaks reported a file outside the scanned items');
        return toFinding({ ...entry, File: undefined }, item.place, item.name);
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
}

const ITEM_PREFIX = 'item-';

function itemFile(folder: string, index: number): string {
  return path.join(folder, `${ITEM_PREFIX}${index}`);
}

function itemIndex(file: string | undefined): number {
  const base = path.basename(file ?? '');
  return base.startsWith(ITEM_PREFIX) ? Number(base.slice(ITEM_PREFIX.length)) : -1;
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
