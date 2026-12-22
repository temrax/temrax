// Which session made a merge whose commits the main line holds itself, and from when to when.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { StoredDecision } from '../src/index.ts';
import { readLandedLines, readMainLine } from '../src/index.ts';
import { pseudonym } from '../src/digest.ts';
import { readOutcomeWindows } from '../src/outcome-windows.ts';
import { parseObserverEvent } from '@temrax/schema/observer-event';
import { git, MAIN, toy, type Toy } from './support/deliveries.ts';
import { event, sha256, tokens } from './support/events.ts';

const at = (time: string) => `2026-01-01T${time}:00Z`;
const rev = (folder: string, name: string) => git(folder, null, 'rev-parse', name).trim();

/** The gate's decision to merge the head of `folder`, onto the main line of that moment. */
function decide(repo: Toy, folder: string, pullRequest: number, time: string): StoredDecision {
  const base = rev(repo.repository, MAIN);
  const head = rev(folder, 'HEAD');
  const tree = git(repo.repository, null, 'merge-tree', '--write-tree', base, head).trim();
  return {
    digest: sha256(`toy-decision-${pullRequest}`),
    pullRequest,
    head,
    merge: { base, tree, verify: sha256(`toy-green-${pullRequest}`), reviewed: false },
    decidedAt: at(time),
  };
}

const land = (repo: Toy, commit: string) => git(repo.repository, null, 'update-ref', MAIN, commit);

/** The windows as `[session, delivery, edge, time]`, for sessions with their response times. */
async function windowsOf(
  repo: Toy,
  decisions: readonly StoredDecision[],
  sessions: Readonly<Record<string, readonly [folder: string, ...times: string[]]>>,
) {
  const { merges } = await readMainLine(
    repo.repository,
    { main: MAIN, idPattern: null },
    decisions,
  );
  const names = new Map(Object.keys(sessions).map((name) => [sha256(name), name]));
  const lines = await readOutcomeWindows(repo.repository, {
    landed: await readLandedLines(repo.repository, merges),
    visits: Object.entries(sessions).map(([name, [worktree, since]]) => ({
      session: sha256(name),
      worktree,
      since: at(since!),
    })),
    events: Object.entries(sessions).flatMap(([name, [, ...times]]) =>
      times.map((time) =>
        event(
          'usage',
          { provider: 'openai', model: 'toy-model', billing: null, tokens: tokens(1, 1) },
          { at: at(time), context: { session: pseudonym('session', sha256(name)) } },
        ),
      ),
    ),
    observedAt: at('23:00'),
    stream: 'operational',
  });
  return lines
    .map((line) => parseObserverEvent(line))
    .map((edge) => [
      names.get(edge.context.session!),
      edge.context.delivery,
      edge.kind === 'time_span' && edge.payload.edge,
      edge.occurredAt,
    ]);
}

test('a session serves its merges one after the other, from its start to the next landing', async (t) => {
  const repo = toy(t);
  const one = repo.worktree('one', 'toy/one', at('01:00'));
  repo.commitIn(one, at('01:20'), 'one.txt', 'one\n', 'First change');
  const first = decide(repo, one, 11, '01:30');
  land(repo, first.head);
  repo.commitIn(one, at('01:40'), 'two.txt', 'two\n', 'Second change');
  const second = decide(repo, one, 12, '01:50');
  // The main line moved before the second merge, so it lands as a merge commit.
  repo.write(at('01:45'), 'other.txt', 'other\n', 'A change of somebody else');
  const moved = decide(repo, one, 12, '01:55');
  const { base, tree } = moved.merge!;
  land(
    repo,
    git(
      repo.repository,
      at('01:52'),
      ...['commit-tree', tree, '-p', base, '-p', moved.head, '-m', 'Merge the second change'],
    ).trim(),
  );
  // A branch from the merged commit holds it as well, but only after it landed.
  const later = repo.worktree('later', 'toy/later', at('02:00'));
  const edges = await windowsOf(repo, [first, second, moved], {
    maker: [one, '01:10', '01:25', '01:35', '01:54', '01:56'],
    follower: [later, '02:01', '02:10'],
  });
  assert.deepEqual(edges, [
    ['maker', '11', 'start', '2026-01-01T01:10:00Z'],
    ['maker', '11', 'end', '2026-01-01T01:30:00Z'],
    ['maker', '12', 'start', '2026-01-01T01:30:00Z'],
  ]);
});

test('a session in the main folder made a merge only when it was alone at work there', async (t) => {
  const repo = toy(t);
  const one = repo.worktree('one', 'toy/one', at('03:00'));
  repo.commitIn(one, at('03:20'), 'one.txt', 'one\n', 'First change');
  const decision = decide(repo, one, 11, '03:30');
  // The main folder takes the merged commit afterwards, as a pull does.
  git(repo.repository, at('03:35'), 'merge', '--quiet', '--ff-only', 'toy/one');
  const agent = [repo.repository, '03:05', '03:19', '03:36'] as const;
  const yesterday = [repo.repository, '00:10', '00:20'] as const;
  assert.deepEqual(await windowsOf(repo, [decision], { agent, yesterday }), [
    ['agent', '11', 'start', '2026-01-01T03:05:00Z'],
  ]);
  const second = [repo.repository, '03:10', '03:25'] as const;
  assert.deepEqual(await windowsOf(repo, [decision], { agent, second }), []);
});
