// A pull request in a temporary Git repository: a base holding the configuration, a head holding
// the delivery, their merge, and the stores the gate reads. Files, records and accounts are
// invented. Records go through the real stores, except the approval store's contract head, which
// is planted in the digest-store form by hand (the approval store keeps it beside a whole plan).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ContractHeadV2 } from '@temrax/schema/verify';
import { canonicalText, sha256, storeContract, type GitRepository } from '@temrax/verify';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import { projectText } from './world.ts';
import type { ConfigOptions } from './world.ts';
import { plainHead, withoutMaintenance } from '../../../supervisor/test/support/fixture-git.ts';

const environment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  ...withoutMaintenance,
  GIT_AUTHOR_NAME: 'Toy Author',
  GIT_AUTHOR_EMAIL: 'toy@example.invalid',
  GIT_COMMITTER_NAME: 'Toy Author',
  GIT_COMMITTER_EMAIL: 'toy@example.invalid',
};

/** The files of the base: sources, the surfaces' paths and their baselines. */
export const baseFiles: Readonly<Record<string, string>> = {
  'src/a.ts': 'export const a = 1;\n',
  'src/b.ts': 'export const b = 1;\n',
  'ui/screen.ts': 'export const screen = 1;\n',
  'baselines/ui/home.png': 'home image 1\n',
  'baselines/charts/line.png': 'line image 1\n',
  'charts/line.ts': 'export const line = 1;\n',
};

export interface GateRepository {
  readonly git: GitRepository;
  readonly base: string;
  readonly head: string;
  readonly merge: string;
  /** Runs Git in the repository and answers its trimmed output. */
  run(...args: string[]): string;
  /** A commit on `parent` that writes `files` (`null` removes one). */
  commitOn(
    parent: string,
    files: Readonly<Record<string, string | null>>,
    message?: string,
  ): string;
  /** The merge commit of `head` onto `base`. */
  mergeOf(base: string, head: string): string;
}

export interface RepositoryOptions {
  readonly config?: ConfigOptions;
  /** The configuration file's text in place of the one `config` gives. */
  readonly configText?: string;
  /** Additional files already present before the delivery. */
  readonly baseFiles?: Readonly<Record<string, string>>;
  /** What the head changes on the base. */
  readonly delivery?: Readonly<Record<string, string | null>>;
}

function newRepository(context: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-gate-'));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const repository = join(folder, 'repository');
  mkdirSync(repository);
  return repository;
}

function commands(repository: string) {
  const run = (...args: string[]) =>
    plainHead(repository, args) ??
    execFileSync(testGit, ['-C', repository, ...args], {
      encoding: 'utf8',
      env: environment,
    }).trim();
  const write = (files: Readonly<Record<string, string | null>>) => {
    for (const [path, text] of Object.entries(files)) {
      const file = join(repository, path);
      if (text === null) rmSync(file, { force: true });
      else {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
      }
    }
  };
  const commit = (message: string) => {
    run('add', '--all');
    run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', message);
    return run('rev-parse', 'HEAD');
  };
  const commitOn: GateRepository['commitOn'] = (parent, files, message = 'Change') => {
    run('checkout', '--quiet', '--detach', parent);
    write(files);
    return commit(message);
  };
  const mergeOf: GateRepository['mergeOf'] = (base, head) => {
    run('checkout', '--quiet', '--detach', base);
    run('-c', 'commit.gpgsign=false', 'merge', '--quiet', '--no-ff', '--no-edit', head);
    return run('rev-parse', 'HEAD');
  };
  return { run, write, commit, commitOn, mergeOf };
}

/** Copy the working tree, objects and store refs. Every command must target the copy. */
export function copyRepository(context: TestContext, source: GateRepository): GateRepository {
  const repository = newRepository(context);
  cpSync(source.git.repository, repository, { recursive: true });
  const { run, commitOn, mergeOf } = commands(repository);
  return { ...source, git: { ...source.git, repository }, run, commitOn, mergeOf };
}

/** A repository with a base, a head that changes the screens surface's paths, and their merge. */
export function gateRepository(
  context: TestContext,
  options: RepositoryOptions = {},
): GateRepository {
  const repository = newRepository(context);
  const { run, write, commit, commitOn, mergeOf } = commands(repository);
  run('init', '--quiet');
  write({
    ...baseFiles,
    ...options.baseFiles,
    'temrax.config.json': options.configText ?? projectText(options.config),
  });
  const base = commit('Base');
  const head = commitOn(
    base,
    options.delivery ?? { 'src/a.ts': 'export const a = 2;\n', 'ui/screen.ts': 'screen 2;\n' },
    'Delivery',
  );
  const merge = mergeOf(base, head);
  return {
    git: { repository, git: testGit },
    base,
    head,
    merge,
    run,
    commitOn,
    mergeOf,
  };
}

/**
 * Adds records to a digest store by hand, in its form: one blob per canonical text, named by its
 * SHA-256, in a commit on the ref's tip.
 */
export function plantRecords(store: GateRepository, ref: string, texts: readonly string[]): void {
  const entries = texts.map((text) => {
    const blob = execFileSync(
      testGit,
      ['-C', store.git.repository, 'hash-object', '-w', '--stdin'],
      {
        input: text,
        encoding: 'utf8',
        env: environment,
      },
    ).trim();
    return `100644 blob ${blob}\t${sha256(text)}`;
  });
  let parent: string | null = null;
  try {
    parent = store.run('rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  } catch {
    parent = null;
  }
  const kept = parent === null ? [] : store.run('ls-tree', parent).split('\n').filter(Boolean);
  const tree = execFileSync(testGit, ['-C', store.git.repository, 'mktree'], {
    input: [...new Set([...kept, ...entries])].join('\n') + '\n',
    encoding: 'utf8',
    env: environment,
  }).trim();
  const commit = store.run(
    'commit-tree',
    tree,
    ...(parent === null ? [] : ['-p', parent]),
    '-m',
    'plant',
  );
  store.run('update-ref', ref, commit);
}

/**
 * Stores `head` as an authorized revision in the contract store and plants it in the approval
 * store, where a delivery's verify plan keeps it; answers its digest.
 */
export async function authorizeContract(
  repository: GateRepository,
  head: ContractHeadV2,
  approvers: readonly string[] = ['Owner-One'],
): Promise<string> {
  const digest = await storeContract(
    { ...repository.git, ref: 'refs/temrax/contracts' },
    head,
    approvers,
  );
  plantRecords(repository, 'refs/temrax/approvals', [canonicalText(head)]);
  return digest;
}
