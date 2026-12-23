import { intervention } from '../../../observer/test/support/world.ts';
// An invented project for `temrax observe`: a repository with a worktree whose line was
// squash-merged as delivery TOY.1 (the subject's first word), a worktree whose line is not merged, and the telemetry
// a host would hold for them (a Claude Code transcript, Codex rollouts, router results). Every
// name, time and value is invented; the transcripts and the router result are the telemetry
// package's recorded examples with the folder, session and commit replaced.
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import { MODEL, type World } from './world.ts';

export const PATTERN = '^TOY\\.[0-9]+$';
export const MAIN = 'refs/heads/main';
// Canaries: values the journal and the report must never hold.
// Built at run time, so no identifier of this form stands in the source.
export const SESSION_CANARY = ['0e1d2c3b', '4a59', '4687', '9a5b', '6c7d8e9f0a1b'].join('-');
export const PROMPT_CANARY = 'Invented prompt canary text';

const fixture = (name: string) =>
  readFileSync(new URL(`../../../telemetry/test/fixtures/${name}`, import.meta.url), 'utf8');

export function git(folder: string, at: string | null, ...args: string[]): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  return execFileSync(testGit, args, {
    cwd: folder,
    env: {
      ...env,
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Toy Author',
      GIT_AUTHOR_EMAIL: 'toy@example.invalid',
      GIT_COMMITTER_NAME: 'Toy Author',
      GIT_COMMITTER_EMAIL: 'toy@example.invalid',
      ...(at === null ? {} : { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at }),
    },
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function put(root: string, file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

function commit(folder: string, at: string, file: string, text: string, message: string): void {
  put(folder, file, text);
  git(folder, at, 'add', '--', file);
  git(folder, at, 'commit', '--quiet', '--no-gpg-sign', '-m', message);
}

export interface Observed {
  readonly repository: string;
  readonly store: string;
  readonly worktree: string;
  readonly runs: string;
  /** The reviewed head of TOY.1 and the head of the line that is not merged. */
  readonly merged: string;
  readonly open: string;
  /** Every file below a folder, relative to it, without Git's own folder and the namespace. */
  files(folder: string): string[];
}

/**
 * The invented project. `lineFiles`, when given, are committed on the TOY.1 line in a commit of
 * their own before its work commit (a project a verification can run on, for example).
 */
export function observed(
  world: World,
  config: unknown,
  lineFiles: Readonly<Record<string, string>> = {},
  /** The main line moved before the landing, and `edited`: its content is not the branch's alone. */
  advanceBase: false | 'moved' | 'edited' = false,
  landedAt = '2030-01-03T00:00:00Z',
): Observed {
  const repository = join(world.root, 'observed');
  mkdirSync(repository);
  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(join(repository, 'temrax.config.json'), `${JSON.stringify(config)}\n`);
  const store = join(world.root, 'observation-store');
  mkdirSync(store);
  const files = Object.entries(lineFiles);
  git(repository, null, 'add', '--', 'temrax.config.json');
  commit(repository, '2030-01-01T00:00:00Z', 'README.md', 'toy\n', 'toy start');
  const worktree = join(world.root, 'wt-toy-one');
  git(
    repository,
    '2030-01-01T01:00:00Z',
    'worktree',
    'add',
    '--quiet',
    '-b',
    'toy/one',
    worktree,
    'main',
  );
  commit(worktree, '2030-01-01T01:20:00Z', 'claim.txt', 'TOY.1\n', 'TOY.1 Claim');
  if (files.length > 0) {
    for (const [file, text] of files) {
      put(worktree, file, text);
      git(worktree, null, 'add', '--', file);
    }
    git(
      worktree,
      '2030-01-01T01:25:00Z',
      'commit',
      '--quiet',
      '--no-gpg-sign',
      '-m',
      'TOY.1 Setup',
    );
  }
  commit(worktree, '2030-01-01T01:30:00Z', 'one.txt', 'one\n', 'TOY.1 Work');
  const merged = git(worktree, null, 'rev-parse', 'HEAD');
  if (advanceBase)
    commit(repository, '2030-01-02T00:00:00Z', 'parallel.txt', 'other work\n', 'base moved');
  git(repository, landedAt, 'merge', '--squash', '--quiet', 'toy/one');
  if (advanceBase === 'edited') {
    writeFileSync(join(repository, 'one.txt'), 'one, edited on the way\n');
    git(repository, null, 'add', '--', 'one.txt');
  }
  git(repository, landedAt, 'commit', '--quiet', '--no-gpg-sign', '-m', 'TOY.1 One thing (#11)');
  const other = join(world.root, 'wt-toy-two');
  git(
    repository,
    '2030-01-03T01:00:00Z',
    'worktree',
    'add',
    '--quiet',
    '-b',
    'toy/two',
    other,
    'main',
  );
  commit(other, '2030-01-03T01:10:00Z', 'two.txt', 'two\n', 'TOY.2 Work, not merged');
  const open = git(other, null, 'rev-parse', 'HEAD');

  // The transcript of a session started in the merged worktree, in Claude Code's project folder.
  const real = realpathSync.native(worktree);
  const project = join(world.home, '.claude', 'projects', real.replace(/[^A-Za-z0-9]/gu, '-'));
  put(
    project,
    `${SESSION_CANARY}.jsonl`,
    fixture('claude-transcript-2.1.334.jsonl')
      .replaceAll('example-session-1', SESSION_CANARY)
      .replaceAll('example-model-a', MODEL)
      .replaceAll('Example prompt text.', PROMPT_CANARY)
      .replaceAll('"/work/example-project"', JSON.stringify(real)),
  );
  // A transcript of another project's folder is never read.
  put(
    join(world.home, '.claude', 'projects', '-elsewhere-project'),
    'other.jsonl',
    fixture('claude-transcript-2.1.334.jsonl'),
  );
  // A rollout recorded in the merged worktree, and one recorded elsewhere.
  const rollout = fixture('codex-rollout-0.171.0.jsonl');
  const sessions = join(world.home, '.codex', 'sessions', '2030', '01', '02');
  put(
    sessions,
    'rollout-2030-01-02T04-00-00-toy.jsonl',
    rollout.replaceAll('"/work/example-project"', JSON.stringify(real)),
  );
  put(sessions, 'rollout-2030-01-02T05-00-00-elsewhere.jsonl', rollout);
  // A rollout that records a network share is compared as text only and never read.
  put(
    sessions,
    'rollout-2030-01-02T06-00-00-share.jsonl',
    rollout.replaceAll(
      '"/work/example-project"',
      JSON.stringify(String.raw`\\example.invalid\share\wt-toy-one`),
    ),
  );
  // A rollout whose first line is no session start names no folder, even when a later line does.
  put(
    sessions,
    'rollout-2030-01-02T07-00-00-headless.jsonl',
    rollout
      .replace('"type":"session_meta"', '"type":"turn_context"')
      .replaceAll('"/work/example-project"', JSON.stringify(real)),
  );

  // Router results: an approval of the merged head, a review of the open line, another format.
  const runs = join(world.root, 'runs');
  const result = (candidate: string, approve: boolean) => {
    const value = JSON.parse(fixture('router-result-v1.json'));
    value.binding.candidate = candidate;
    value.verdictLine = approve ? 'VERDICT: APPROVE' : 'VERDICT: REQUEST_CHANGES';
    value.findings = approve ? { blocker: 0, major: 0, minor: 0 } : value.findings;
    // An OpenAI model of the bundled catalog, so the attempt is valued.
    for (const attempt of value.attempts) attempt.model = 'gpt-6.1-sol';
    return `${JSON.stringify(value, null, 2)}\n`;
  };
  put(join(runs, 'approve'), 'result.json', result(merged, true));
  put(join(runs, 'open'), 'result.json', result(open, false));
  put(join(runs, 'legacy'), 'result.json', '{"job":"example-job","status":"DONE","attempts":[]}\n');
  return {
    store,
    repository,
    worktree: real,
    runs,
    merged,
    open,
    files(folder) {
      const found: string[] = [];
      const walk = (current: string) => {
        for (const name of readdirSync(current)) {
          if (name === '.git' || name === '.temrax') continue;
          const path = join(current, name);
          found.push(relative(folder, path));
          if (statSync(path).isDirectory()) walk(path);
        }
      };
      walk(folder);
      return found.sort();
    },
  };
}

export function verificationFact() {
  return {
    ...intervention(),
    eventId: 'e'.repeat(64),
    kind: 'verification_outcome',
    context: { delivery: 'TOY.1', client: 'verify' },
    source: { adapter: 'verify-result', adapterVersion: 2, formatVersion: '1' },
    payload: {
      run: 'c'.repeat(64),
      candidate: 'd'.repeat(40),
      status: 'passed',
      complete: true,
      gateValid: null,
    },
  };
}
