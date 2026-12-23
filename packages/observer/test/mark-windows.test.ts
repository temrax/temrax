// From when the work before a session's first mark counts for the change of that mark. Every name,
// time and value is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseObserverEvent } from '@temrax/schema/observer-event';
import { readMainLine } from '../src/index.ts';
import { markWindows, readMarkedSessions, type PlacedMark } from '../src/mark-windows.ts';
import { pseudonym } from '../src/digest.ts';
import type { SessionPlace } from '../src/work-windows.ts';
import { git, ID_PATTERN, MAIN, toy } from './support/deliveries.ts';
import { usage } from './support/world.ts';

const SESSION = 'a'.repeat(64);
const HERE = 'b'.repeat(64);
const HOOK = 'c'.repeat(64);
const stored = pseudonym('session', SESSION);
const at = (minute: string) => `2026-02-01T${minute}:00.000Z`;

test('a session keeps its time before the branch only when nothing else is known of it', async (t) => {
  const repo = toy(t);
  const elsewhere = repo.worktree('elsewhere', 'toy/elsewhere', at('08:00'));
  // Main moves at 10:00, after the session began. The branch starts there.
  repo.write(at('10:00'), 'other.txt', 'other\n', 'TOY.1 Another change (#1)');
  const branch = repo.worktree('branch', 'toy/branch', at('10:10'));
  repo.commitIn(branch, at('10:20'), 'one.txt', 'one\n', 'TOY.2 Work');
  const head = git(branch, null, 'rev-parse', 'HEAD').trim();
  const old = git(repo.repository, null, 'rev-parse', 'main').trim();
  repo.squash('toy/branch', at('11:00'), 'TOY.2 The change (#2)');
  const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });

  const mark: PlacedMark = { session: SESSION, worktree: HERE, head, at: at('10:30') };
  const file: SessionPlace = { session: SESSION, worktree: branch, since: at('09:00') };
  const hook = (worktree: string, since: string, until?: string): SessionPlace => ({
    ...{ session: stored, hook: HOOK, worktree, since: at(since) },
    ...(until ? { until: at(until) } : {}),
  });
  const begins = async (visits: readonly SessionPlace[], marks: readonly PlacedMark[] = [mark]) => {
    const sessions = await readMarkedSessions(repo.repository, {
      ...{ marks, merges, main: MAIN, roots: new Map([[HERE, branch]]) },
    });
    const first = { ...usage(), occurredAt: at('09:00'), context: { session: stored } };
    const { lines, since } = markWindows(sessions, {
      ...{ merges, visits, stream: 'operational', observedAt: at('12:00') },
      events: [parseObserverEvent(JSON.stringify(first))],
    });
    // Whatever the change does not get, no other rule places either.
    assert.equal(since.get(stored), at('09:00'));
    const [start] = lines
      .map((line) => parseObserverEvent(line))
      .filter(({ context }) => context.delivery === 'TOY.2');
    return start?.occurredAt?.slice(11, 16);
  };

  assert.equal(await begins([file]), '09:00');
  const until = { ...file, until: at('09:30') };
  assert.equal(await begins([until, hook(branch, '09:30')]), '09:00');

  // It was elsewhere, or nobody knows where it was.
  assert.equal(await begins([]), '10:00');
  assert.equal(await begins([{ ...file, worktree: elsewhere }]), '10:00');
  assert.equal(await begins([{ ...file, since: at('09:10') }]), '10:00');
  assert.equal(await begins([until, hook(branch, '09:40')]), '10:00');
  assert.equal(await begins([until, hook(elsewhere, '09:30', '09:50')]), '10:00');
  assert.equal(await begins([until]), '10:00');

  // It had left a mark for a change that main held by then.
  assert.equal(await begins([file], [{ ...mark, head: old, at: at('10:15') }, mark]), '10:00');

  // Who names the pull request steers it, and that begins before the branch.
  assert.equal(await begins([], [{ ...mark, pullRequest: 2 }]), '09:00');
});
