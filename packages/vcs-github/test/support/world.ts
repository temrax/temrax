// A records repository in a temporary folder and a GitHub that answers with recorded answers: the
// answers have the shape GitHub's GraphQL API gives for the adapter's own query and mutation, and no
// test reaches the network. Repository names, node IDs and texts are invented.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ReportStore, ReviewReport } from '@temrax/core/vcs';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import {
  ADVANCE_MUTATION,
  DEFAULT_BRANCH_QUERY,
  ENQUEUE_MUTATION,
  HEAD_CHECKS_QUERY,
  LANDING_QUERY,
  MERGE_LANDING_QUERY,
  READ_QUERY,
} from '../../src/answers.ts';
import { githubVcs, type GitHubRunner, type GitHubVcsOptions } from '../../src/github.ts';

export const REPOSITORY = 'example-owner/example-repo';
export const NODE = 'PR_kwDOExample0007';

export const environment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  ),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_AUTHOR_DATE: '2001-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2001-01-01T00:00:00Z',
};

/** A bare records repository with a few commits of flat file trees. */
export function records(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'temrax-vcs-github-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, 'records.git');
  execFileSync(testGit, ['init', '-q', '--bare', '--initial-branch=main', repository], {
    env: environment,
  });
  const git = (args: readonly string[], input?: string) =>
    execFileSync(testGit, ['--git-dir', repository, ...args], {
      env: environment,
      input,
      encoding: 'utf8',
    }).trim();
  const tree = (files: Readonly<Record<string, string>>) =>
    git(
      ['mktree'],
      Object.entries(files)
        .map(([name, text]) => {
          const blob = git(['hash-object', '-w', '--stdin'], text);
          return `100644 blob ${blob}\t${name}\n`;
        })
        .join(''),
    );
  const commit = (files: Readonly<Record<string, string>>, parents: readonly string[] = []) =>
    git([
      'commit-tree',
      tree(files),
      ...parents.flatMap((parent) => ['-p', parent]),
      '-m',
      'fixture',
    ]);
  // The fork point, then `main` and the pull request's head each change another file; `clash`
  // changes the file `main` changed.
  const fork = commit({ 'a.txt': 'a1\n', 'b.txt': 'b1\n' });
  const base = commit({ 'a.txt': 'a1\n', 'b.txt': 'b2\n' }, [fork]);
  const head = commit({ 'a.txt': 'a2\n', 'b.txt': 'b1\n' }, [fork]);
  const clash = commit({ 'a.txt': 'a1\n', 'b.txt': 'b3\n' }, [fork]);
  const merged = tree({ 'a.txt': 'a2\n', 'b.txt': 'b2\n' });
  return {
    root,
    local: { repository, git: testGit },
    git,
    tree,
    commit,
    fork,
    base,
    head,
    clash,
    merged,
  };
}

export interface Call {
  readonly args: readonly string[];
  /** The GraphQL text and variables, read back from the argument vector. */
  readonly query: string;
  readonly variables: Readonly<Record<string, string>>;
}

export interface Answer {
  readonly exit: number | null;
  readonly stdout: string;
}

/** A recorded answer of `READ_QUERY` for an open, ready pull request into `main`. */
export function pullAnswer(
  pull: Readonly<Record<string, unknown>>,
  repository: Readonly<Record<string, unknown>> = {},
): string {
  return JSON.stringify({
    data: {
      repository: {
        defaultBranchRef: { name: 'main' },
        mergeQueue: { id: 'MQ_kwDOExample0001' },
        pullRequest: {
          id: NODE,
          number: 7,
          state: 'OPEN',
          isDraft: false,
          headRefOid: 'f'.repeat(40),
          baseRefName: 'main',
          baseRefOid: 'e'.repeat(40),
          baseRef: { target: { oid: 'e'.repeat(40) } },
          mergeCommit: null,
          mergeQueueEntry: null,
          ...pull,
        },
        ...repository,
      },
    },
  });
}

/** The recorded answer of a missing pull request, as GitHub gives it. */
export const MISSING = JSON.stringify({
  data: {
    repository: {
      defaultBranchRef: { name: 'main' },
      mergeQueue: { id: 'MQ_kwDOExample0001' },
      pullRequest: null,
    },
  },
  errors: [
    {
      type: 'NOT_FOUND',
      path: ['repository', 'pullRequest'],
      locations: [{ line: 1, column: 160 }],
      message: 'Could not resolve to a PullRequest with the number of 7.',
    },
  ],
});

/** A merge queue entry as the adapter's selection answers it: its ID only. */
export const ENTRY = { id: 'MQE_kwDOExample0001' };

/** The recorded answer of an enqueue that names its queue entry. */
export const enqueueAnswer = () =>
  JSON.stringify({
    data: { enqueuePullRequest: { mergeQueueEntry: ENTRY } },
  });

/** A GitHub that answers each read with `read()` and each enqueue with `enqueue()`. */
export function platform(answers: {
  read: (count: number) => Answer;
  enqueue?: (head: string) => Answer;
  landing?: (count: number) => Answer;
  advance?: (variables: Call['variables']) => Answer;
  defaultBranch?: () => Answer;
  checks?: (oid: string) => Answer;
}) {
  const calls: Call[] = [];
  let reads = 0;
  let landings = 0;
  const runner: GitHubRunner = {
    run: async (args, input) => {
      if (input !== null) throw new Error('the adapter sends no input');
      const variables: Record<string, string> = {};
      for (let index = 0; index < args.length; index += 1) {
        if (args[index] === '-f' || args[index] === '-F') {
          const field = args[index + 1] ?? '';
          const at = field.indexOf('=');
          variables[field.slice(0, at)] = field.slice(at + 1);
        }
      }
      const query = variables.query ?? '';
      calls.push({ args: [...args], query, variables });
      let answer: Answer;
      if (query === READ_QUERY) answer = answers.read((reads += 1));
      else if (query === DEFAULT_BRANCH_QUERY && answers.defaultBranch)
        answer = answers.defaultBranch();
      else if ((query === LANDING_QUERY || query === MERGE_LANDING_QUERY) && answers.landing)
        answer = answers.landing(++landings);
      else if (query === ADVANCE_MUTATION && answers.advance) answer = answers.advance(variables);
      else if (query === ENQUEUE_MUTATION && answers.enqueue)
        answer = answers.enqueue(variables.head ?? '');
      else if (query === HEAD_CHECKS_QUERY)
        answer = answers.checks ? answers.checks(variables.oid ?? '') : { exit: 1, stdout: '' };
      else throw new Error('an unexpected GitHub call');
      return { exit: answer.exit, stdout: new TextEncoder().encode(answer.stdout) };
    },
  };
  return {
    runner,
    calls,
    advances: () => calls.filter((call) => call.query === ADVANCE_MUTATION),
    enqueues: () => calls.filter((call) => call.query === ENQUEUE_MUTATION),
    checkReads: () => calls.filter((call) => call.query === HEAD_CHECKS_QUERY),
  };
}

/** A recorded answer of `HEAD_CHECKS_QUERY` for a commit's status check rollup. */
export function headChecksAnswer(options: {
  readonly contexts?: readonly Readonly<Record<string, unknown>>[];
  readonly requiredRules?: readonly string[];
  readonly classicRequired?: readonly string[];
  readonly requiresStatusChecks?: boolean;
  readonly refUpdateRule?: Readonly<Record<string, unknown>> | null;
  readonly rulesTotalCount?: number;
}) {
  const ruleNodes =
    options.requiredRules && options.requiredRules.length > 0
      ? [
          {
            type: 'REQUIRED_STATUS_CHECKS',
            parameters: {
              requiredStatusChecks: options.requiredRules.map((context) => ({ context })),
            },
          },
        ]
      : [];
  return JSON.stringify({
    data: {
      repository: {
        defaultBranchRef: {
          branchProtectionRule:
            options.classicRequired !== undefined || options.requiresStatusChecks !== undefined
              ? {
                  requiresStatusChecks: options.requiresStatusChecks ?? true,
                  requiredStatusCheckContexts: options.classicRequired ?? [],
                }
              : null,
          refUpdateRule: options.refUpdateRule ?? null,
          rules: {
            totalCount: options.rulesTotalCount ?? ruleNodes.length,
            nodes: ruleNodes,
          },
        },
        object: {
          statusCheckRollup: {
            contexts: {
              nodes: options.contexts ?? [],
            },
          },
        },
      },
    },
  });
}

/** The recorded answer of `DEFAULT_BRANCH_QUERY`. */
export const defaultBranchAnswer = (name: string, tip: string, nameWithOwner = REPOSITORY) =>
  JSON.stringify({
    data: { repository: { nameWithOwner, defaultBranchRef: { name, target: { oid: tip } } } },
  });

/** What GitHub answers for a repository that the account does not see, or that is not there. */
export const MISSING_REPOSITORY = JSON.stringify({
  data: { repository: null },
  errors: [
    {
      type: 'NOT_FOUND',
      path: ['repository'],
      locations: [{ line: 1, column: 40 }],
      message: "Could not resolve to a Repository with the name 'example-owner/example-repo'.",
    },
  ],
});

/** What GitHub shows of the rules of a branch: none, or these. */
export const branchRules = (
  types: readonly string[] = [],
  classic: Readonly<Record<string, unknown>> | null = null,
) => ({
  branchProtectionRule: classic,
  refUpdateRule: classic && { __typename: 'RefUpdateRule' },
  rules: {
    totalCount: types.length,
    nodes: types.map((type): object => ({ type, parameters: null })),
  },
});

/** The options of a classic protection as Temrax asks for them, with these turned on. */
export const classicRule = (...on: readonly string[]) => ({
  requiredApprovingReviewCount: null,
  requiresCodeOwnerReviews: false,
  requiredStatusCheckContexts: [],
  ...Object.fromEntries(
    [
      'requiresApprovingReviews',
      'requiresStatusChecks',
      'requiresCommitSignatures',
      'requiresLinearHistory',
      'requiresConversationResolution',
      'requiresDeployments',
      'restrictsPushes',
      'lockBranch',
    ].map((name) => [name, on.includes(name)]),
  ),
});

/** The parameters of a rule on pull requests that asks for no approval. */
export const pullParameters = (allowedMergeMethods: readonly string[] | null) => ({
  allowedMergeMethods,
  requiredApprovingReviewCount: 0,
  requireCodeOwnerReview: false,
});

/** A default branch without a rule and its same-repository PR, before or after a fast-forward. */

export function landingAnswer(
  base: string,
  head: string,
  merged = false,
  main = 'main',
  nameWithOwner = REPOSITORY,
) {
  return {
    data: {
      repository: {
        id: 'R_example',
        nameWithOwner,
        squashMergeAllowed: true,
        mergeCommitAllowed: true,
        rebaseMergeAllowed: true,
        defaultBranchRef: {
          name: main,
          target: { oid: merged ? head : base },
          ...branchRules(),
        },
        pullRequest: {
          number: 7,
          state: merged ? 'MERGED' : 'OPEN',
          isDraft: false,
          isCrossRepository: false,
          isMergeQueueEnabled: false,
          baseRefName: main,
          baseRefOid: base,
          headRefOid: head,
          mergeCommit: merged ? { oid: head } : null,
        },
      },
    },
  };
}

/** A report store in memory that keeps the first text per record. */
export function memoryReports() {
  const stored = new Map<string, ReviewReport>();
  const store: ReportStore = {
    add: async (id, report) => {
      const key = `${id} ${report.record}`;
      if (stored.has(key)) return { repeated: true };
      stored.set(key, report);
      return { repeated: false };
    },
  };
  return { store, stored };
}

/** The adapter on the invented repository with the given platform and records. */
export function adapter(
  runner: GitHubRunner,
  local: GitHubVcsOptions['local'],
  reports: ReportStore = memoryReports().store,
  options: Partial<GitHubVcsOptions> = {},
) {
  const pause = async () => {};
  return githubVcs({ repository: REPOSITORY, runner, local, reports, pause, ...options });
}

export const ok = (stdout: string): Answer => ({ exit: 0, stdout });
