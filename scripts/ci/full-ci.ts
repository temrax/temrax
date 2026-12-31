// A scheduled or manual CI on main runs both complete suites. An install check alone
// says nothing about the Windows test matrix. Use jobs from one run and attempt.
import assert from 'node:assert/strict';
import { MAX_MERGE_GROUP_WINDOWS_PARTS, MAX_PARTS } from './test-parts.ts';

interface Run {
  id: number;
  run_attempt: number;
  event: string;
  path: string;
  repository: { full_name: string; id: number };
  head_repository: { id: number };
  head_branch: string;
  head_sha: string;
  status: string;
  conclusion: string;
  created_at: string;
}

interface Job extends Pick<Run, 'run_attempt' | 'head_sha' | 'status' | 'conclusion'> {
  name: string;
  run_id: number;
}

const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

export function fullRun(source: unknown, sha?: string, group = false): Run {
  const answer = source as { total_count: number; workflow_runs: Run[] };
  assert(
    Array.isArray(answer.workflow_runs) && answer.total_count === answer.workflow_runs.length,
    'incomplete CI history',
  );
  const run = answer.workflow_runs
    .filter((item) =>
      group
        ? item.event === 'merge_group'
        : item.event === 'schedule' || item.event === 'workflow_dispatch',
    )
    .sort((a, b) => b.id - a.id)[0];
  assert(
    run &&
      positive(run.id) &&
      positive(run.run_attempt) &&
      run.path === '.github/workflows/ci.yml' &&
      run.repository.full_name === 'temrax/temrax' &&
      positive(run.repository.id) &&
      run.head_repository.id === run.repository.id &&
      (group
        ? /^gh-readonly-queue\/main\/pr-[1-9]\d*-[a-f0-9]{40}$/u.test(run.head_branch)
        : run.head_branch === 'main') &&
      /^[a-f0-9]{40}$/.test(run.head_sha) &&
      (sha === undefined || run.head_sha === sha) &&
      run.status === 'completed' &&
      run.conclusion === 'success',
    'a successful full CI run on main is required',
  );
  return run;
}

export function jobsPath(run: Run): string {
  return `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`;
}

export function checkWindows(run: Run, source: unknown): void {
  const { total_count, jobs } = source as { total_count: number; jobs: Job[] };
  assert(Array.isArray(jobs) && total_count === jobs.length, 'incomplete CI job list');
  const count = jobs.filter((job) => job.name.startsWith('windows-test (')).length;
  const limit = run.event === 'merge_group' ? MAX_MERGE_GROUP_WINDOWS_PARTS : MAX_PARTS.windows;
  assert(count >= 1 && count <= limit, 'missing Windows tests');
  const required = [
    'plan',
    'ci-gate',
    'windows-proof',
    ...Array.from({ length: count }, (_, i) => `windows-test (part ${i + 1} of ${count})`),
  ];
  for (const name of required) {
    const matches = jobs.filter((job) => job.name === name);
    const job = matches[0];
    assert(
      matches.length === 1 &&
        job &&
        job.run_id === run.id &&
        job.run_attempt === run.run_attempt &&
        job.head_sha === run.head_sha &&
        job.status === 'completed' &&
        job.conclusion === 'success',
      'missing or failed ' + name,
    );
  }
}

export async function recentFullRun(
  read: (path: string) => Promise<unknown>,
  now: number,
): Promise<boolean> {
  try {
    // Look at the latest run of either kind, including cancellations and incomplete runs.
    const runs = await Promise.all(
      ['schedule', 'workflow_dispatch'].map(async (event) => {
        const answer = (await read(
          '/actions/workflows/ci.yml/runs?branch=main&event=' + event + '&per_page=1',
        )) as { total_count: number; workflow_runs: Run[] };
        assert(
          Number.isSafeInteger(answer.total_count) &&
            answer.total_count >= 0 &&
            Array.isArray(answer.workflow_runs) &&
            answer.workflow_runs.length === Math.min(1, answer.total_count) &&
            answer.workflow_runs.every((run) => run.event === event && positive(run.id)),
        );
        return answer.workflow_runs;
      }),
    );
    const entries = runs.flat();
    const run = fullRun({ workflow_runs: entries, total_count: entries.length });
    const age = now - Date.parse(run.created_at);
    if (!(age >= 0 && age < 24 * 3600_000)) return false;
    checkWindows(run, await read('/' + jobsPath(run)));
    return true;
  } catch {
    return false;
  }
}
