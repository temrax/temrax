// Which session made a merge whose commits the main line holds itself, and from when to when.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test, { type TestContext } from 'node:test';
import type { StoredDecision } from '../src/index.ts';
import { defaultPredicate, landedCommits, readLandedLines, readMainLine } from '../src/index.ts';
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

function gitReplies(t: TestContext, answer: (args: readonly string[]) => string) {
  const read = t.mock.method(
    childProcess,
    'execFile',
    (_file: string, args: string[], _options: unknown, done: (err: null, data: Buffer) => void) =>
      done(null, Buffer.from(answer(args))),
  );
  syncBuiltinESMExports();
  t.after(() => {
    read.mock.restore();
    syncBuiltinESMExports();
  });
}

test('a manual merge binds its second parent without inventing a gate decision', async (t) => {
  const base = '1'.repeat(40);
  const head = '2'.repeat(40);
  const commit = '3'.repeat(40);
  const tree = '4'.repeat(40);
  const delivery = '11';
  const merge = { delivery, pullRequest: 11, commit, tree, base, mergedAt: at('01:30') };
  const seconds = Date.parse(at('01:20')) / 1000;
  let parents = [base, head];
  gitReplies(t, (args) => {
    if (args.includes('--ignore-missing')) return base;
    if (args.includes('--parents'))
      return [commit, ...parents].join(' ') + '\n' + head + ' ' + base;
    assert.ok(args.includes('--no-walk'));
    return [head, seconds, seconds, '', ''].join('\0');
  });
  const lines = await readLandedLines(import.meta.dirname, [merge]);
  const bound = landedCommits(lines);
  assert.equal(bound.get(head), delivery);
  assert.equal(bound.has(base), false);
  assert.deepEqual(lines[0]!.merge, merge);
  assert.equal(defaultPredicate.judge({ delivery, merges: [lines[0]!.merge] }, []).checked, false);
  for (parents of [[base], [base, head, '5'.repeat(40)], [head, base]]) {
    assert.deepEqual(await readLandedLines(import.meta.dirname, [merge]), []);
  }
});

test('a branch switch bounds both the answers and the window', async (t) => {
  const folder = import.meta.dirname;
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const tree = 'c'.repeat(40);
  const entry = (time: string, subject: string, commit: string) =>
    [`HEAD@{${Date.parse(at(time)) / 1000}}`, subject, commit, tree].join('\0');
  const history = [
    entry('01:24', 'checkout: moving from fix to other', base),
    entry('01:20', 'commit: fix', head),
    entry('01:15', 'checkout: moving from other to fix', base),
    entry('01:00', 'commit: unrelated', base),
  ];
  gitReplies(t, (args) => {
    if (args.includes('worktree')) return `worktree ${folder}\0\0`;
    assert.ok(args.includes('--walk-reflogs'));
    return history.join('\n');
  });
  const session = sha256('switch');
  const merge = {
    delivery: '11',
    pullRequest: 11,
    commit: head,
    tree,
    mergedAt: at('01:30'),
    decision: { base, head, headOnMain: true, verify: null, level: null },
  };
  const windows = async (...times: string[]) => {
    const lines = await readOutcomeWindows(folder, {
      landed: [{ merge, commits: new Set([head]), committedAt: at('01:20') }],
      visits: [{ session, worktree: folder, since: at('01:00') }],
      events: times.map((time) =>
        event(
          'usage',
          { provider: 'openai', model: 'toy-model', billing: null, tokens: tokens(1, 1) },
          { at: at(time), context: { session: pseudonym('session', session) } },
        ),
      ),
      observedAt: at('02:00'),
      stream: 'operational',
    });
    return lines.map((line) => parseObserverEvent(line).occurredAt);
  };
  assert.deepEqual(await windows('01:05', '01:12', '01:19', '01:25'), [
    '2026-01-01T01:15:00.000Z',
    '2026-01-01T01:24:00.000Z',
  ]);
  assert.deepEqual(await windows('01:05', '01:12', '01:24'), []);
  history.pop();
  assert.deepEqual(await windows('01:12'), []);
  assert.equal((await windows('01:15'))[0], '2026-01-01T01:15:00.000Z');
  // Git starts a new worktree with a blank entry and an immediate reset to the same HEAD.
  // Its first session can include planning before the checkout. A real move still bounds it.
  history[2] = entry('01:15', 'reset: moving to HEAD', base);
  history.push(entry('01:15', '', base));
  assert.deepEqual(await windows('01:12', '01:19'), [at('01:00'), '2026-01-01T01:24:00.000Z']);
  history[2] = entry('01:15', 'checkout: moving from other to fix', base);
  assert.equal((await windows('01:12', '01:19'))[0], '2026-01-01T01:15:00.000Z');
});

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

test('answers follow the checked out branch independently of the order and delay of landings', async (t) => {
  const folder = import.meta.dirname;
  const session = sha256('branch-order');
  const base = 'a'.repeat(40);
  const atMinute = (minute: number) => new Date(Date.UTC(2026, 0, 1, 1, minute)).toISOString();
  let history: string[] = [];
  gitReplies(t, (args) => {
    if (args.includes('worktree')) return 'worktree ' + folder + '\0\0';
    assert.ok(args.includes('--walk-reflogs'));
    return history.join('\n');
  });
  let seed = 207;
  const random = (size: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * size);
  };
  for (let pass = 0; pass < 64; pass++) {
    history = [];
    const count = 2 + random(4);
    const expected = new Map<number, string>();
    const landed = [];
    let minute = 1;
    for (let i = 1; i <= count; i++) {
      const head = String(i).repeat(40);
      const tree = String(i + 1).repeat(40);
      const record = (when: number, what: string, id: string) =>
        history.unshift(
          ['HEAD@{' + Date.parse(atMinute(when)) / 1000 + '}', what, id, tree].join('\0'),
        );
      record(minute, 'checkout: moving from old to topic' + i, base);
      // The reference assigns each answer immediately, without looking at merge times.
      expected.set(minute, String(i));
      expected.set(minute + 1 + random(3), String(i));
      const committedAt = atMinute(minute + 4);
      record(minute + 4, 'commit: change', head);
      const mergedAt = atMinute(minute + 5 + random(50));
      const merge = {
        delivery: String(i),
        pullRequest: i,
        commit: head,
        tree,
        mergedAt,
        decision: { base, head, headOnMain: true, verify: null, level: null },
      };
      landed.push({ merge, commits: new Set([head]), committedAt });
      minute += 5 + random(3);
    }
    history.unshift(
      [
        'HEAD@{' + Date.parse(atMinute(minute)) / 1000 + '}',
        'checkout: moving from last to main',
        base,
        base,
      ].join('\0'),
    );
    landed.sort((a, b) => a.merge.mergedAt.localeCompare(b.merge.mergedAt));
    const lines = await readOutcomeWindows(folder, {
      landed,
      visits: [{ session, worktree: folder, since: atMinute(0) }],
      events: [...expected.keys()].map((time) =>
        event(
          'usage',
          { provider: 'openai', model: 'toy-model', billing: null, tokens: tokens(1, 1) },
          { at: atMinute(time), context: { session: pseudonym('session', session) } },
        ),
      ),
      observedAt: atMinute(100),
      stream: 'operational',
    });
    const spans = new Map<string, { from?: string; to?: string; delivery?: string }>();
    for (const line of lines) {
      const edge = parseObserverEvent(line);
      assert.ok(edge.kind === 'time_span' && edge.occurredAt && edge.context.delivery);
      const interval = spans.get(edge.payload.span) ?? {};
      interval.delivery = edge.context.delivery;
      interval[edge.payload.edge === 'start' ? 'from' : 'to'] = edge.occurredAt;
      spans.set(edge.payload.span, interval);
    }
    for (const [when, branch] of expected) {
      const time = atMinute(when);
      const matches = [...spans.values()].filter(
        ({ from, to }) => from && from <= time && (!to || time < to),
      );
      assert.deepEqual(
        matches.map((m) => m.delivery),
        [branch],
        'pass ' + pass + ' at ' + when,
      );
    }
  }
});
