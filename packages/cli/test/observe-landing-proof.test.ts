import assert from 'node:assert/strict';
import { observationSettings } from '@temrax/core/observation';
import { landingProof, streamLayout } from '@temrax/observer';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { GhRunner } from '@temrax/ci-github-actions';
import { canonicalJson } from '@temrax/verify';
import { observedProject, readLandingProofs, SOURCE_OPTIONS } from '../src/observe.ts';
import { parseOptions } from '../src/options.ts';
import { git } from './support/observed.ts';
import {
  byHand,
  digest,
  sha256,
  storeFast,
  typed,
  unmarkedBranch,
} from './support/observe-outcome.ts';
import { mergedPull } from './support/timing-pull.ts';

test('a squash keeps its timeline head offline without changing the journal or looking up older landings', async (t) => {
  const { world, repository, main, at, change, decided, squash } = byHand(t);
  const origin = 'refs/remotes/origin/main';
  // byHand starts with one landed pull request. Add 999 for a history of 1,000.
  const history = unmarkedBranch(
    repository,
    'older',
    Array.from({ length: 999 }, (_, index) => ({
      at: at('05:00'),
      file: 'status.txt',
      message: 'Previous change (#' + (100 + index) + ')',
    })),
  );
  git(repository, null, 'update-ref', origin, history);
  const base = main();
  const branch = change('stock', at('10:00'), origin);
  const head = decided(11, branch, '10:01');
  const tree = git(branch, null, 'rev-parse', 'HEAD^{tree}');
  const proof = {
    schemaVersion: 1,
    kind: 'delivery-proof',
    subject: { base, head, tree },
    verify: digest('d'),
    review: null,
    criteria: [
      {
        id: 'stock',
        in: null,
        text: 'remaining',
        expected: '2',
        state: 'proven',
        by: 'test',
        reason: null,
        named: 'before',
        changed: null,
      },
    ],
    none: null,
    unreadable: 0,
  };
  storeFast(repository, 'proofs', [canonicalJson(proof)], at('10:01'));
  squash(branch, at('10:02'), 11);
  const commit = main();
  const name = 'toy-org/toy-repo';
  const vcs = mergedPull(head, base);
  vcs.data.repository.pullRequest.mergeCommit.oid = commit;
  const timeline = {
    data: {
      repository: {
        nameWithOwner: name,
        pullRequest: {
          number: 11,
          createdAt: at('10:00'),
          mergedAt: at('10:02'),
          isDraft: false,
          headRefOid: head,
          mergeCommit: { oid: commit },
          timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] },
        },
      },
    },
  };
  const calls: string[] = [];
  const runner: GhRunner = {
    async run(args) {
      const kind =
        args[1] !== 'graphql'
          ? 'other'
          : args.some((arg) => arg.includes('baseRefName'))
            ? 'pull'
            : 'timeline';
      calls.push(kind);
      if (kind === 'other') return { exit: 1, stdout: new Uint8Array() };
      return {
        exit: 0,
        stdout: new TextEncoder().encode(JSON.stringify(kind === 'pull' ? vcs : timeline)),
      };
    },
  };
  const host = { ...world.host, github: () => runner };
  const root = join(world.root, 'observation');
  mkdirSync(root);
  const args = ['--root', root, '--main', origin, '--record-repository', name];
  const options = parseOptions(['--repository', repository, ...args], SOURCE_OPTIONS);
  const open = async () => (await observedProject(host, options)).open();
  const result = await typed(t, { ...world, host }, repository, {}, [
    ...args,
    '--github-repository',
    name,
    '--github-pull-request',
    '11',
  ]);
  assert.equal(result.exit, 0, JSON.stringify(result.line));
  const first = await (await open()).stored();
  assert.ok(first);
  const mergeIds = (lines: readonly string[]) =>
    lines
      .map((line) => JSON.parse(line).event)
      .filter((event) => event.source?.adapter === 'git-merge')
      .map((event) => event.eventId)
      .sort();
  const ids = mergeIds(first.lines);
  assert.equal(ids.length, 1001);
  // The exact bytes used by git-merge before proof support, including the order of the fields.
  const old = JSON.stringify({
    delivery: '11',
    commit,
    base,
    tree,
    mergedAt: new Date(at('10:02')).toISOString(),
    pullRequest: 11,
    repository: name,
  });
  assert.ok(ids.includes(sha256(['git-merge', sha256(old), 'merge', 'landing'].join('\n'))));
  assert.equal(first.proofsSince, new Date(at('10:01')).toISOString());
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(
    calls.filter((call) => call !== 'other'),
    ['timeline', 'pull'],
  );
  const count = calls.length;
  assert.deepEqual(first.landingProofs.get(commit), { state: 'verified', record: proof });
  const second = await (await open()).collect();
  assert.ok(second.view);
  assert.deepEqual(second.view.landingProofs.get(commit), { state: 'verified', record: proof });
  assert.deepEqual(mergeIds(second.view.lines), ids);
  assert.equal(calls.length, count);
  const layout = streamLayout(root, observationSettings(first.config), 'operational');
  rmSync(join(root, ...layout.streamLevels, 'landed-heads.json'));
  const offline = await (await open()).stored();
  assert.deepEqual(offline?.landingProofs.get(commit), {
    state: 'open',
    reason: 'head_unknown',
    record: null,
  });
  assert.equal(calls.length, count);
});

test('a newer or damaged record leaves an explicit gap while valid siblings still count', async (t) => {
  const { repository, at } = byHand(t);
  const subject = { base: 'a'.repeat(40), head: 'b'.repeat(40), tree: 'c'.repeat(40) };
  const record = {
    schemaVersion: 1,
    kind: 'delivery-proof',
    subject,
    verify: digest('d'),
    review: null,
    criteria: [],
    none: 'nothing requested',
    unreadable: 0,
  };
  const newer = canonicalJson({ ...record, schemaVersion: 2 });
  storeFast(repository, 'proofs', [newer], at('10:01'));
  storeFast(repository, 'proofs', [newer, '{', canonicalJson(record)], at('10:04'), true);
  const stored = await readLandingProofs(repository);
  assert.deepEqual(stored, {
    proofs: [record],
    unreadable: true,
    since: new Date(at('10:01')).toISOString(),
  });
  const merge = {
    delivery: '7',
    commit: subject.head,
    pullRequest: 7,
    tree: subject.tree,
    mergedAt: at('10:05'),
    decision: {
      head: subject.head,
      base: subject.base,
      headOnMain: true,
      level: 'tests' as const,
      verify: record.verify,
    },
  };
  const facts = { ...stored, heads: new Map<string, string>() };
  assert.deepEqual(landingProof(merge, facts), { state: 'open', reason: 'no_criteria', record });
  assert.deepEqual(landingProof({ ...merge, tree: 'f'.repeat(40) }, facts), {
    state: 'open',
    reason: 'records_unreadable',
    record: null,
  });
});
