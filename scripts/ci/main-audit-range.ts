// Scope selection for the push audit of `main` (`.github/workflows/main-audit.yml`).
//
//   node scripts/ci/main-audit-range.ts
//
// Environment: GITHUB_REPOSITORY, GITHUB_REPOSITORY_ID, GITHUB_SHA, GITHUB_API_URL,
// GITHUB_TOKEN (read access) and GITHUB_OUTPUT, set by GitHub Actions.
//
// When a strict first-parent ancestor of HEAD already has one unambiguous green `Main audit` push
// run on `main` (newest attempt, one complete step set) and no commit newly reachable from HEAD
// since that ancestor touched any rule, scanner, workflow or tool file, both audit scans run on
// `<lastGreen>..<HEAD>`. Every other case fails closed to a full-history scan (`range=`).

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

import { baseAudit, type RepositoryApi } from '../queue-gate/v5/base-audit.ts';
import { repositoryIdOf, requiredEnvironment } from './queue-rules.ts';

const OBJECT_ID = /^[0-9a-f]{40}$/u;
const MAX_LOOKBACK = 10;
const API_TIMEOUT_MS = 20_000;
const MAX_GIT_BUFFER = 64 * 1024 * 1024;

/** Folders whose change anywhere in the scanned interval requires an immediate full-history scan. */
export const FULL_SCAN_PREFIXES: readonly string[] = [
  '.githooks/',
  '.github/workflows/',
  'scripts/ci/',
  'scripts/queue-gate/',
];

/** Files whose change anywhere in the scanned interval requires an immediate full-history scan. */
export const FULL_SCAN_FILES: readonly string[] = [
  '.gitleaks.toml',
  '.gitleaksignore',
  'temrax.config.json',
  'temrax.pin.json',
];

export type AuditScopeReason =
  | 'unchanged_rules_scanner_and_tool'
  | 'shallow_repository'
  | 'no_prior_commit'
  | 'prior_audit_unreadable'
  | 'no_prior_green_audit'
  | 'empty_commit_range'
  | 'changed_paths_unreadable'
  | 'rule_scanner_or_tool_changed';

export interface AuditScope {
  readonly mode: 'incremental' | 'full';
  /** Empty string for a full scan; `<lastGreen>..<head>` for an incremental scan. */
  readonly range: string;
  readonly reason: AuditScopeReason;
  readonly base: string | null;
  readonly head: string;
  /** First triggering path when `reason === 'rule_scanner_or_tool_changed'`. */
  readonly trigger: string | null;
}

export interface AuditScopeGit {
  readonly isShallow: () => boolean;
  readonly head: () => string;
  /** Strict first-parent line starting at `head`, at most `maxCount` commits. */
  readonly firstParentLine: (head: string, maxCount: number) => readonly string[];
  /** All commits reachable from `head` and not from `base` (`git rev-list base..head`). */
  readonly rangeCommits: (base: string, head: string) => readonly string[];
  /** Every path touched by any commit in `commits`, including merges and reverted changes. */
  readonly touchedPaths: (commits: readonly string[]) => readonly string[];
}

/** Whether touching `filePath` changes rules, scanner, workflows, or audit tooling. */
export function triggersFullScan(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/').toLowerCase();
  if (FULL_SCAN_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  if (FULL_SCAN_FILES.includes(normalized)) return true;
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return base === '.gitleaks.toml' || base === '.gitleaksignore';
}

function parseNullPaths(output: string): readonly string[] {
  if (output === '') return [];
  if (!output.endsWith('\0')) throw new Error('git diff-tree output is not NUL-terminated');
  return output.slice(0, -1).split('\0').filter(Boolean);
}

/** Local Git reader for `decideAuditScope`, using `--no-replace-objects` everywhere. */
export function createAuditScopeGit(cwd: string): AuditScopeGit {
  const runGit = (args: readonly string[], input?: string): string =>
    execFileSync('git', ['--no-replace-objects', ...args], {
      cwd,
      encoding: 'utf8',
      input,
      maxBuffer: MAX_GIT_BUFFER,
    });
  return {
    isShallow: () => runGit(['rev-parse', '--is-shallow-repository']).trim() === 'true',
    head: () => runGit(['rev-parse', 'HEAD']).trim(),
    firstParentLine: (head, maxCount) =>
      runGit(['rev-list', '--first-parent', `--max-count=${maxCount}`, head])
        .split(/\r?\n/u)
        .filter(Boolean),
    rangeCommits: (base, head) =>
      runGit(['rev-list', `${base}..${head}`])
        .split(/\r?\n/u)
        .filter(Boolean),
    touchedPaths: (commits) => {
      if (commits.length === 0) return [];
      const output = runGit(
        [
          'diff-tree',
          '--no-commit-id',
          '--no-renames',
          '--name-only',
          '-r',
          '-m',
          '--root',
          '-z',
          '--stdin',
        ],
        `${commits.join('\n')}\n`,
      );
      return parseNullPaths(output);
    },
  };
}

/**
 * Decides whether `Main audit` can scan `<lastGreen>..<head>` or must run a full-history scan.
 * Fails closed to `full` on any missing, unreadable, ambiguous, shallow, or rule/tool-changed state.
 */
export async function decideAuditScope(input: {
  readonly expectedHead?: string;
  readonly repositoryId: string;
  readonly git: AuditScopeGit;
  readonly api: RepositoryApi;
  readonly maxLookback?: number;
}): Promise<AuditScope> {
  const head = input.git.head();
  if (!OBJECT_ID.test(head)) throw new Error('HEAD is not a full commit hash');
  if (input.expectedHead !== undefined && input.expectedHead !== head)
    throw new Error('checked-out HEAD does not match GITHUB_SHA');

  const full = (
    reason: AuditScopeReason,
    base: string | null = null,
    trigger: string | null = null,
  ): AuditScope => ({ mode: 'full', range: '', reason, base, head, trigger });

  if (input.git.isShallow()) return full('shallow_repository');

  const lookback = input.maxLookback ?? MAX_LOOKBACK;
  const line = input.git.firstParentLine(head, lookback + 1);
  if (line[0] !== head || line.length < 2) return full('no_prior_commit');
  const ancestors = line.slice(1);

  let lastGreen: string | null = null;
  for (const ancestor of ancestors) {
    if (!OBJECT_ID.test(ancestor) || ancestor === head) return full('no_prior_green_audit');
    const verdict = await baseAudit(ancestor, input.repositoryId, input.api);
    if (verdict.reason === null) {
      lastGreen = ancestor;
      break;
    }
    if (verdict.reason === 'base_audit_unreadable') return full('prior_audit_unreadable');
  }
  if (lastGreen === null) return full('no_prior_green_audit');

  const commits = input.git.rangeCommits(lastGreen, head);
  if (
    commits.length === 0 ||
    !commits.includes(head) ||
    commits.includes(lastGreen) ||
    !commits.every((sha) => OBJECT_ID.test(sha))
  )
    return full('empty_commit_range', lastGreen);

  let paths: readonly string[];
  try {
    paths = input.git.touchedPaths(commits);
  } catch {
    return full('changed_paths_unreadable', lastGreen);
  }
  const trigger = paths.find(triggersFullScan);
  if (trigger !== undefined) return full('rule_scanner_or_tool_changed', lastGreen, trigger);

  return {
    mode: 'incremental',
    range: `${lastGreen}..${head}`,
    reason: 'unchanged_rules_scanner_and_tool',
    base: lastGreen,
    head,
    trigger: null,
  };
}

function createRepositoryApi(): RepositoryApi {
  const repository = requiredEnvironment('GITHUB_REPOSITORY');
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
  const token = requiredEnvironment('GITHUB_TOKEN');
  return async (question: string) => {
    const response = await fetch(`${apiUrl}/repos/${repository}${question}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    return { status: response.status, text: await response.text() };
  };
}

function writeOutputs(file: string, scope: AuditScope): void {
  const entries = [
    ['mode', scope.mode],
    ['range', scope.range],
    ['reason', scope.reason],
  ] as const;
  for (const [key, value] of entries) {
    if (/[\r\n]/u.test(value)) throw new Error(`audit scope output ${key} contains a line break`);
  }
  appendFileSync(file, `${entries.map(([key, value]) => `${key}=${value}`).join('\n')}\n`);
}

async function main(): Promise<void> {
  const repositoryId = String(repositoryIdOf(requiredEnvironment('GITHUB_REPOSITORY_ID')));
  const expectedHead = requiredEnvironment('GITHUB_SHA');
  const outputFile = requiredEnvironment('GITHUB_OUTPUT');
  const scope = await decideAuditScope({
    expectedHead,
    repositoryId,
    git: createAuditScopeGit(process.cwd()),
    api: createRepositoryApi(),
  });
  writeOutputs(outputFile, scope);
  const detail = scope.trigger
    ? ` (${scope.reason}: ${scope.trigger})`
    : scope.range
      ? ` (${scope.range})`
      : ` (${scope.reason})`;
  process.stdout.write(`audit scope: ${scope.mode}${detail}\n`);
}

if (import.meta.main) await main();
