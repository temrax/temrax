// A completed scheduled run on main is the only source of issue text. Never include logs.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const title = 'Daily CI on main needs attention';
const repository = 'temrax/temrax';

interface Event {
  repository: { id: number; full_name: string };
  workflow_run: {
    id: number;
    run_attempt: number;
    head_repository: { id: number };
    head_sha: string;
    head_branch: string;
    path: string;
    event: string;
    status: string;
    conclusion: string;
  };
}

interface Issue {
  number: number;
  title: string;
  user: { login: string };
  state: string;
  pull_request?: unknown;
}

export function report(event: Event, open: () => Issue[]) {
  const run = event.workflow_run;
  if (
    event.repository.full_name !== repository ||
    run.head_repository.id !== event.repository.id ||
    run.path !== '.github/workflows/ci.yml' ||
    run.head_branch !== 'main' ||
    run.event !== 'schedule' ||
    run.status !== 'completed' ||
    run.conclusion === 'success'
  )
    return undefined;
  if (
    !/^[0-9a-f]{40}$/.test(run.head_sha) ||
    !Number.isSafeInteger(run.id) ||
    run.id < 1 ||
    !Number.isSafeInteger(run.run_attempt) ||
    run.run_attempt < 1
  )
    throw new Error('invalid daily run');
  const link = `https://github.com/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}`;
  const body = `[Daily CI](${link}) did not pass on ${run.head_sha}. Check the failed or cancelled jobs and restore the full run before release.\n`;
  const issue = open().find(
    (item) =>
      item.state === 'open' &&
      item.user.login === 'github-actions[bot]' &&
      !item.pull_request &&
      item.title === title &&
      Number.isSafeInteger(item.number) &&
      item.number > 0,
  );
  const args = issue ? ['comment', String(issue.number)] : ['create', '--title', title];
  return { args, body };
}

function openIssues(): Issue[] {
  const pages = execFileSync(
    'gh',
    [
      'api',
      '--paginate',
      '--slurp',
      `repos/${repository}/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100`,
    ],
    { encoding: 'utf8' },
  );
  return (JSON.parse(pages) as Issue[][]).flat();
}

if (import.meta.main) {
  const action = report(
    JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? '', 'utf8')) as Event,
    openIssues,
  );
  if (action) {
    const folder = mkdtempSync(join(tmpdir(), 'daily-ci-'));
    try {
      const file = join(folder, 'body.md');
      writeFileSync(file, action.body);
      execFileSync(
        process.execPath,
        ['scripts/checked-gh.ts', 'issue', ...action.args, '--body-file', file],
        { stdio: 'inherit' },
      );
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
}
