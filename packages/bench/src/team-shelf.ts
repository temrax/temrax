import assert from 'node:assert/strict';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import type { MergeRequest, PullState } from '@temrax/core/vcs';
import { createLocalVcs, openLocalVcs } from '@temrax/vcs-local';
import { shelfGit } from './shelf.ts';

const main = 'refs/heads/main';
const lock = 'refs/temrax/merge-locks/main';
const project = JSON.stringify({
  schemaVersion: 7,
  operation: { mode: 'team' },
  delivery: {
    stages: [
      {
        component: 'queue-gate',
        stage: 'required',
        date: '2026-01-01',
        evidence: 'local gate',
        decision: 'require the shelf check',
      },
    ],
  },
  mergeGovernance: { approvers: ['toy-owner'] },
});

export async function seedTeamShelf(root: string) {
  const directory = join(root, 'shelf.git');
  const vcs = await createLocalVcs(directory);
  const git = shelfGit(root, directory);
  function entry(name: string, content = name) {
    const blob = git(['hash-object', '-w', '--stdin'], content + '\n');
    return `100644 blob ${blob}\t${name}\n`;
  }
  const config = entry('temrax.config.json', project);
  const empty = git(['mktree'], config);
  const base = git(['commit-tree', empty, '-m', 'Empty shelf']);
  git(['update-ref', '--create-reflog', main, base]);
  const kiteFile = entry('kite');
  const boatFile = entry('boat');
  const both = git(['mktree'], boatFile + kiteFile + config);
  async function delivery(id: number, file: string): Promise<MergeRequest> {
    const tree = git(['mktree'], file + config);
    const head = git(['commit-tree', tree, '-p', base, '-m', 'Add toy']);
    await vcs.openDraft({ id, base, head });
    await vcs.ready(id);
    return { id, base, head, tree };
  }
  const kite = await delivery(1, kiteFile);
  const boat = await delivery(2, boatFile);
  return { directory, kite, boat, both };
}

export type TeamSeed = Awaited<ReturnType<typeof seedTeamShelf>>;

export async function teamShelf(root: string, queue: boolean, seed?: TeamSeed) {
  const directory = join(root, 'shelf.git');
  const { kite, boat, both } = seed ?? (await seedTeamShelf(root));
  if (seed)
    await cp(seed.directory, directory, { recursive: true, errorOnExist: true, force: false });
  const git = shelfGit(root, directory);
  if (queue) git(['config', 'temrax.mergeQueue', 'true']);
  const vcs = await openLocalVcs(directory);

  function checkPull({ id, base, head }: MergeRequest, state: PullState) {
    const text = git(['show', `refs/temrax/pulls/${id}:pr.json`]);
    assert.deepEqual(JSON.parse(text), { version: 1, id, base, head, state });
  }

  // The local adapter has no edit operation. Model the author updating the same ready
  // request and its two reachability pins after the earlier attempt was refused.
  function updateBoat(base: string): MergeRequest {
    checkPull(boat, 'ready');
    const { id } = boat;
    const head = git(['commit-tree', both, '-p', base, '-m', 'Add boat beside kite']);
    const record = JSON.stringify({ version: 1, id, base, head, state: 'ready' });
    const blob = git(['hash-object', '-w', '--stdin'], record + '\n');
    const tree = git(['mktree'], `100644 blob ${blob}\tpr.json\n`);
    const pins = `refs/temrax/revisions/${id}`;
    git(
      ['update-ref', '--stdin'],
      [
        `verify ${main} ${base}`,
        `update refs/temrax/pulls/${id} ${tree}`,
        `update ${pins}/base ${base} ${boat.base}`,
        `update ${pins}/head ${head} ${boat.head}`,
        '',
      ].join('\n'),
    );
    return { id, base, head, tree: both };
  }

  function inspect(commit: string) {
    const [tree, ...parents] = git(['show', '-s', '--format=%T %P', commit]).split(' ');
    return { commit, tree: tree!, parents };
  }

  return {
    vcs,
    kite,
    boat,
    checkPull,
    updateBoat,
    inspect,
    actAs: (account: string) => git(['config', '--local', 'temrax.account', account]),
    reports: (id: number) =>
      git(['for-each-ref', '--format=%(objectname)', `refs/temrax/reports/${id}`]),
    reportText: (id: number, digest: string) =>
      git(['show', `refs/temrax/reports/${id}:${digest}.md`]),
    projectAt: (base: string) => git(['show', `${base}:temrax.config.json`]),
    restock: () => git(['update-ref', main, kite.head, kite.base]),
    tip: () => git(['rev-parse', main]),
    holder: () => git(['cat-file', 'blob', lock]).split('\n')[0]!,
    checkUnlocked: () => assert.equal(git(['for-each-ref', lock]), ''),
    // Even an intervening publication later undone appears here.
    history: () => git(['reflog', 'show', '--format=%H', main]).split('\n').reverse(),
  };
}

export type TeamShelf = Awaited<ReturnType<typeof teamShelf>>;
