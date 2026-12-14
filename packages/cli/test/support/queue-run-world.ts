// A pull request in the merge queue for `temrax gate queue-run`: a remote repository given by its
// full path holds main at B, the pull request head H, the group commit Q and the published records,
// and the command fetches all it reads from there; GitHub answers the queue read with recorded
// answers through the host's seam. Repositories, records and entries are invented; everything lies
// below the test's folder.
import assert from 'node:assert/strict';
import teamProject from '../../../core/test/fixtures/team-project.json' with { type: 'json' };
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { writeContractChoice } from '@temrax/gate';
import { baseConfiguration, gitGovernanceStore, storeContract } from '@temrax/verify';
import { placesOf } from '../../src/places.ts';
import type { Host } from '../../src/host.ts';
import {
  contractHead,
  projectText,
  verdict,
  type VerdictOptions,
} from '../../../gate/test/support/world.ts';
import { entry, queueAnswer, queuePlatform } from '../../../vcs-github/test/support/queue-world.ts';
import { ok, type Answer } from '../../../vcs-github/test/support/world.ts';
import { gitPath, makeWorld, RELEASE } from './world.ts';

export const NAME = 'example-org/example-repo';
export const PULL = 7;

const GIT_ENV = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 'Example Author',
  GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Example Author',
  GIT_COMMITTER_EMAIL: 'author@example.invalid',
};

export function git(directory: string, args: readonly string[]): string {
  return execFileSync(gitPath(), ['-C', directory, ...args], {
    encoding: 'utf8',
    env: GIT_ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** The remote with B, H, Q and the published records, and the host. */
export async function queueWorld(t: TestContext) {
  const world = makeWorld(t);
  const work = join(world.root, 'work');
  const remote = join(world.root, 'remote.git');
  mkdirSync(work);
  git(work, ['init', '--quiet', '--initial-branch', 'main']);
  writeFiles(work, {
    'src/a.ts': 'export const a = 1;\n',
    'docs/a.md': 'A document.\n',
    'temrax.config.json': projectText({
      gateEffect: 'required',
      version: 6,
      extra: {
        operation: teamProject.operation,
        delivery: teamProject.delivery,
        security: { providerData: RELEASE },
      },
    }),
  });
  git(work, ['add', '--all']);
  git(work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Base']);
  const base = git(work, ['rev-parse', 'HEAD']);
  writeFiles(work, { 'src/a.ts': 'export const a = 2;\n' });
  git(work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--all', '-m', 'Delivery']);
  const head = git(work, ['rev-parse', 'HEAD']);
  const tree = git(work, ['merge-tree', '--write-tree', base, head]).split('\n')[0]!;
  const group = git(work, ['commit-tree', tree, '-p', base, '-m', `Delivery (#${PULL})`]);
  git(world.root, ['init', '--quiet', '--bare', remote]);
  git(work, [
    'push',
    '--quiet',
    remote,
    `${base}:refs/heads/main`,
    `${head}:refs/pull/${PULL}/head`,
    `${group}:refs/heads/gh-readonly-queue/main/pr-${PULL}-${base}`,
  ]);
  const records = { repository: remote, git: gitPath() };
  const config = (await baseConfiguration(records, base)).config;
  const contract = await storeContract(
    { ...records, ref: 'refs/temrax/contracts' },
    contractHead(),
    ['Owner-One'],
  );
  const chosen = await writeContractChoice(records, config, {
    repository: NAME,
    pullRequest: PULL,
    head,
    contract,
  });
  assert.equal(chosen.status, 'written');

  const current = () =>
    ok(
      queueAnswer(
        [entry({ group: { commit: group, parents: [base] }, base, pull: { number: PULL, head } })],
        base,
      ),
    );
  const out = join(world.root, 'out');
  return {
    world,
    remote,
    base,
    head,
    group,
    tree,
    contract,
    out,
    current,
    hostWith(read: (count: number) => Answer, execution?: Host['execution']) {
      const github = queuePlatform(read);
      const host: Host = {
        ...world.host,
        github: () => github.runner,
        ...(execution === undefined ? {} : { execution }),
      };
      return { host, github };
    },
    /** A verdict on (B, H) unless the options name another pair, published in the remote. */
    async addVerdict(fields: VerdictOptions = {}): Promise<string> {
      return (
        await gitGovernanceStore(records, 'verdict').add({
          ...verdict({ repository: NAME, pullRequest: PULL, base, head, ...fields }),
          schemaVersion: 2,
          team: { account: 'example-developer' },
        })
      ).digest;
    },
    args(fields: Readonly<Record<string, string>> = {}, extra: readonly string[] = []): string[] {
      const values: Record<string, string> = {
        '--remote': remote,
        '--repository-name': NAME,
        '--base': base,
        '--group': group,
        '--run': '48283980645',
        '--attempt': '1',
        '--out': out,
        '--gh': join(world.root, 'gh-stand-in'),
        '--git': gitPath(),
        ...fields,
      };
      return [
        'gate',
        'queue-run',
        ...Object.entries(values).flat(),
        '--enforcing',
        'scripts/ci/',
        '--enforcing',
        'scripts/pinned-gate.ts',
        ...extra,
      ];
    },
    last: () => JSON.parse(world.lines.at(-1)!) as Record<string, any>,
    runsLeft: () => {
      const folder = join(placesOf(world.home).state, 'gate', 'queue-runs');
      return existsSync(folder) ? readdirSync(folder) : [];
    },
  };
}

export type QueueWorld = Awaited<ReturnType<typeof queueWorld>>;
