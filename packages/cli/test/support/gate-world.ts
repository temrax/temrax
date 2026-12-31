// A pull request for `temrax gate`: the bare repository of the local VCS adapter holding the base,
// the head, the pull request and every store, a worktree of it at the head (the checkout a recheck
// reads), an authorized version-2 contract head in the contract and approval stores, and its file.
// Files, records, accounts and repositories are invented; everything lies below the test's folder.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ContractHeadV2 } from '@temrax/schema/verify';
import { createLocalVcs } from '@temrax/vcs-local';
import type { LocalVcs } from '@temrax/vcs-local';
import { approvalStoreMessage, canonicalText, sha256, storeContract } from '@temrax/verify';
import { run } from '../../src/cli.ts';
import type { Host } from '../../src/host.ts';
import teamProject from '../../../core/test/fixtures/team-project.json' with { type: 'json' };
import { contractHead, projectText, screens } from '../../../gate/test/support/world.ts';
import type { ConfigOptions } from '../../../gate/test/support/world.ts';
import { withSmallNode } from './small-node.ts';
import { gitPath, makeWorld } from './world.ts';
import type { World } from './world.ts';
import { plainHead, withoutMaintenance } from '../../../supervisor/test/support/fixture-git.ts';

export const PULL = 7;
export const NAME = 'example-org/example-repo';
export const APPROVER = 'Owner-One';
/** The serialized merge tests require the server gate and isolate verification from reviews. */
export const teamGateConfig: ConfigOptions = {
  required: [],
  gateEffect: 'required',
  approvers: [APPROVER],
  extra: { operation: teamProject.operation, delivery: teamProject.delivery },
};
/** A digest no evidence store holds: the gate judges without a green record. */
export const ABSENT_GREEN = sha256('no green record of this delivery');

const GIT_ENV = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  ...withoutMaintenance,
  GIT_AUTHOR_NAME: 'Example Author',
  GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Example Author',
  GIT_COMMITTER_EMAIL: 'author@example.invalid',
};

/** Runs Git in `directory` and answers its trimmed output. */
export function git(directory: string, args: readonly string[], input?: string): string {
  const head = plainHead(directory, args);
  if (head !== null) return head;
  return execFileSync(gitPath(), ['-C', directory, ...args], {
    encoding: 'utf8',
    env: GIT_ENV,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(input === undefined ? {} : { input }),
  }).trim();
}

/** The files of the base: a source, the screens surface's path and baseline, ignored reports. */
export const BASE_FILES: Readonly<Record<string, string>> = {
  'src/a.ts': 'export const a = 1;\n',
  'ui/screen.ts': 'export const screen = 1;\n',
  'baselines/ui/home.png': 'home image 1\n',
  '.gitignore': '.temrax/\n',
};

/** The delivery: a source change and a change of the screens surface's paths. */
export const DELIVERY: Readonly<Record<string, string>> = {
  'src/a.ts': 'export const a = 2;\n',
  'ui/screen.ts': 'export const screen = 2;\n',
};

export interface GateWorldOptions {
  /** The base configuration; the gate is `required` unless it says otherwise. */
  readonly config?: ConfigOptions;
  /** The exact text of the base configuration, in place of `config`. */
  readonly configText?: string;
  readonly delivery?: Readonly<Record<string, string>>;
  /** Further files of the base, such as a project a verify run can test. */
  readonly files?: Readonly<Record<string, string>>;
  readonly contract?: ContractHeadV2;
  /** Open the adapter in queue mode: a merge enqueues. */
  readonly queue?: boolean;
}

export interface GateWorld {
  readonly world: World;
  readonly host: Host;
  /** The bare repository of the local VCS adapter. */
  readonly bare: string;
  /** A worktree of the bare repository at the head. */
  readonly checkout: string;
  /** The working repository the commits were made in. */
  readonly work: string;
  readonly base: string;
  readonly head: string;
  readonly vcs: LocalVcs;
  /** The contract head file and its record digest. */
  readonly contractFile: string;
  readonly contract: string;
  /** The arguments of `temrax gate` for this pull request, then `extra`. */
  gateArgs(extra?: readonly string[]): string[];
  /** The arguments of `temrax gate accept` for this pull request, then `extra`. */
  acceptArgs(extra?: readonly string[]): string[];
  /** Runs the CLI on `argv` with `host` (the world's by default); answers the exit code. */
  run(argv: readonly string[], host?: Host): Promise<number>;
  /** The last output line, parsed. */
  last(): Record<string, any>;
  /** The commit `refs/heads/main` of the bare repository names. */
  main(): string;
  /** The tip of a ref of the bare repository, or `null` without one. */
  tip(ref: string): string | null;
  /** A commit on `parent` in the working repository, pushed to the bare repository. */
  commitOn(parent: string, files: Readonly<Record<string, string>>, message: string): string;
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

/** Adds canonical record texts to a digest store by hand, in its form, on the ref's tip. */
/**
 * Adds texts to a store by hand. With `message`, in the store form: the stores' identity and that
 * message (the approval store is published and checked in that form); without, a plain commit.
 */
export function plantRecords(
  bare: string,
  ref: string,
  texts: readonly string[],
  message: string | null = null,
): void {
  const entries = texts.map(
    (text) => `100644 blob ${git(bare, ['hash-object', '-w', '--stdin'], text)}\t${sha256(text)}`,
  );
  let parent: string | null;
  try {
    parent = git(bare, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  } catch {
    parent = null;
  }
  const kept = parent === null ? [] : git(bare, ['ls-tree', parent]).split('\n').filter(Boolean);
  const tree = git(bare, ['mktree'], [...new Set([...kept, ...entries])].join('\n') + '\n');
  const args = [
    'commit-tree',
    tree,
    ...(parent === null ? [] : ['-p', parent]),
    '-m',
    message ?? 'plant',
  ];
  const commit =
    message === null
      ? git(bare, args)
      : execFileSync(gitPath(), ['-C', bare, ...args], {
          encoding: 'utf8',
          env: {
            ...GIT_ENV,
            GIT_AUTHOR_NAME: 'Temrax verify',
            GIT_AUTHOR_EMAIL: 'verify@temrax.invalid',
            GIT_COMMITTER_NAME: 'Temrax verify',
            GIT_COMMITTER_EMAIL: 'verify@temrax.invalid',
          },
        }).trim();
  git(bare, ['update-ref', ref, commit]);
}

export async function gateWorld(
  t: TestContext,
  options: GateWorldOptions = {},
): Promise<GateWorld> {
  const world = withSmallNode(makeWorld(t));
  const work = join(world.root, 'work');
  const bare = join(world.root, 'vcs');
  const checkout = join(world.root, 'checkout');
  mkdirSync(work);
  git(work, ['init', '--quiet', '--initial-branch', 'main']);
  const commit = (message: string) => {
    git(work, ['add', '--all']);
    git(work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', message]);
    return git(work, ['rev-parse', 'HEAD']);
  };
  writeFiles(work, {
    ...BASE_FILES,
    ...options.files,
    'temrax.config.json':
      options.configText ?? projectText({ gateEffect: 'required', ...options.config }),
  });
  const base = commit('Invented base');
  writeFiles(work, options.delivery ?? DELIVERY);
  const head = commit('Invented delivery');
  const vcs = await createLocalVcs(bare, { queue: options.queue === true });
  git(work, ['push', '--quiet', bare, `${base}:refs/heads/main`, `${head}:refs/heads/delivery`]);
  git(bare, ['worktree', 'add', '--quiet', '--detach', checkout, head]);
  // A worktree keeps its index; nothing of the bare repository's own state changes.
  t.after(() => rmSync(checkout, { recursive: true, force: true }));

  const contractHeadRecord = options.contract ?? contractHead({ surfaces: [screens] });
  const store = { repository: bare, git: gitPath() };
  const contract = await storeContract(
    { ...store, ref: 'refs/temrax/contracts' },
    contractHeadRecord,
    [APPROVER],
  );
  plantRecords(
    bare,
    'refs/temrax/approvals',
    [canonicalText(contractHeadRecord)],
    approvalStoreMessage,
  );
  const contractFile = join(world.root, 'contract-head.json');
  writeFileSync(contractFile, canonicalText(contractHeadRecord));

  await vcs.openDraft({ id: PULL, base, head });
  await vcs.ready(PULL);

  const pullArgs = [
    '--repository',
    bare,
    '--repository-name',
    NAME,
    '--pull-request',
    String(PULL),
    '--contract',
    contractFile,
    '--git',
    gitPath(),
  ];
  const tip = (ref: string) => {
    try {
      return git(bare, ['rev-parse', '--verify', '--quiet', ref]);
    } catch {
      return null;
    }
  };
  return {
    world,
    host: world.host,
    bare,
    checkout,
    work,
    base,
    head,
    vcs,
    contractFile,
    contract,
    gateArgs: (extra = []) => [
      'gate',
      ...pullArgs,
      '--green',
      ABSENT_GREEN,
      '--checkout',
      checkout,
      ...extra,
    ],
    acceptArgs: (extra = []) => ['gate', 'accept', ...pullArgs, ...extra],
    run: (argv, host = world.host) => run(argv, host),
    last: () => JSON.parse(world.lines.at(-1)!) as Record<string, any>,
    main: () => git(bare, ['rev-parse', 'refs/heads/main']),
    tip,
    commitOn(parent, files, message) {
      git(work, ['checkout', '--quiet', '--detach', parent]);
      writeFiles(work, files);
      const made = commit(message);
      git(work, ['push', '--quiet', bare, `${made}:refs/heads/topic-${made.slice(0, 12)}`]);
      return made;
    },
  };
}
