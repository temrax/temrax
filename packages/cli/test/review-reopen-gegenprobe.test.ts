// Counter-test of when a stored verdict answers and when a new round starts, with which delta and
// up to which limit. The oracle was written by a separate author from the words of
// `docs/design/review-command.md` alone ("Rounds and the delta review" and "A correction outside the
// judged files"): a pure function over maps of file entries, without Temrax code or Git. Every step
// of a walk changes these maps, and the commits of the disposable repository are built from them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { CONFIG, onPlatform } from './support/review-platform.ts';
import { gitPath } from './support/world.ts';

// ---- The model and the oracle ----

/** Path to entry: the mode, a space and the text. An absent path has no entry. */
type Files = Readonly<Record<string, string>>;

/** The merge base and the head of the pull request. */
interface Pair {
  readonly base: Files;
  readonly head: Files;
}

interface Round extends Pair {
  readonly red: boolean;
}

interface Model extends Pair {
  readonly judged: readonly string[];
  readonly limit: number;
  readonly rounds: readonly Round[];
}

type Expected =
  | { readonly status: 'current' | 'rounds_exhausted' }
  | { readonly status: 'review'; readonly round: number; readonly delta: readonly string[] };

const differing = (one: Files, other: Files): string[] =>
  [...new Set([...Object.keys(one), ...Object.keys(other)])]
    .filter((path) => one[path] !== other[path])
    .sort();

function expected(now: Model): Expected {
  const { judged, limit, rounds } = now;
  const newest = rounds.at(-1);
  // The note gives round 1 a scope and names no delta, so the walks compare none for it.
  if (newest === undefined) return { status: 'review', round: 1, delta: [] };
  const moved = new Set([...differing(newest.base, now.base), ...differing(newest.head, now.head)]);
  let delta = judged.filter((path) => moved.has(path)).sort();
  if (delta.length === 0 && newest.red) {
    const own = new Set([...differing(newest.base, newest.head), ...differing(now.base, now.head)]);
    delta = differing(newest.head, now.head).filter((path) => own.has(path));
  }
  if (delta.length === 0) return { status: 'current' };
  // Only these two causes open a round in this model, and each costs one unit now and later.
  // So the units spent are the rounds recorded.
  if (rounds.length >= limit) return { status: 'rounds_exhausted' };
  return { status: 'review', round: rounds.length + 1, delta };
}

// ---- The walk: one step for the model and for the repository ----

const judged = 'packages/a/src/x.ts';
const other = 'packages/b/src/other.ts';
const script = 'scripts/build.sh';
const added = 'docs/added.md';
const elsewhere = 'packages/c/src/elsewhere.ts';

const text = (content: string | number, mode = '100644') => `${mode} ${content}\n`;

/** A commit whose tree is exactly `files`. */
function commit(repository: string, files: Files, parents: readonly string[]): string {
  const data = (content: string) => `data ${Buffer.byteLength(content)}\n${content}\n`;
  const [first, ...merged] = parents;
  const input = [
    'commit refs/heads/walk\nmark :1\ncommitter Example <example@example.invalid> 1760000000 +0000\n',
    data('step'),
    `from ${first}\n`,
    ...merged.map((parent) => `merge ${parent}\n`),
    'deleteall\n',
    ...Object.entries(files).map(
      ([path, entry]) => `M ${entry.slice(0, 6)} inline ${path}\n${data(entry.slice(7))}`,
    ),
    '\nget-mark :1\ndone\n',
  ].join('');
  const args = ['-C', repository, 'fast-import', '--quiet', '--force', '--done'];
  return execFileSync(gitPath(), args, { encoding: 'utf8', input }).trim();
}

function walk(t: TestContext, limit: number, start: Files = {}) {
  const required = [{ role: 'code-review', paths: [judged] }];
  const review = { ...CONFIG.review, rounds: limit, shortCheck: false, required };
  const config = { ...CONFIG, review };
  const p = onPlatform(t, config);
  const make = (files: Files, ...parents: string[]) => commit(p.world.repository, files, parents);

  let main: Files = {
    'temrax.config.json': text(JSON.stringify(config)),
    [judged]: text(0),
    [other]: text(0),
    [script]: text(0),
    [elsewhere]: text(0),
  };
  let base = main;
  let head: Files = { ...main, [judged]: text(1), [other]: text(1), [script]: text(1), ...start };
  const rounds: Round[] = [];
  p.tip = make(main, p.world.base);
  p.head = make(head, p.tip);

  /** The pull request's own entries on top of main now. */
  const carry = () => {
    const own = differing(base, head).map((path) => [path, head[path]!] as const);
    head = { ...main, ...Object.fromEntries(own) };
    base = main;
  };
  const oracle = () => expected({ base, head, judged: [judged], limit, rounds });
  const said = () => JSON.stringify(p.last());

  return {
    /** A commit on main alone. */
    land(files: Files) {
      main = { ...main, ...files };
      p.tip = make(main, p.tip);
    },
    /** A commit on the head; no files give an empty commit. */
    push(files: Files = {}) {
      head = { ...head, ...files };
      p.head = make(head, p.head);
    },
    merge() {
      carry();
      p.head = make(head, p.head, p.tip);
    },
    rebase(files: Files) {
      carry();
      head = { ...head, ...files };
      p.head = make(head, p.tip);
    },
    async status() {
      const want = oracle();
      assert.equal(await run(p.args('status'), p.host), EXIT.passed, said());
      const { status, round, delta } = p.last().plan;
      assert.deepEqual(want.status === 'review' ? { status, round, delta } : { status }, want);
    },
    /** `colour` is the reviewer's answer if a job is due. */
    async run(colour: 'red' | 'green') {
      const want = oracle();
      const { requests, calls } = p.api;
      p.api.answer = colour === 'red' ? 'VERDICT: REQUEST_CHANGES' : 'VERDICT: APPROVE';
      const exit = await run(p.args('run'), p.host);
      if (want.status === 'review') {
        rounds.push({ red: colour === 'red', base, head });
        assert.equal(p.last().status, 'written', said());
        assert.equal(p.last().record.round, want.round);
        assert.equal(p.api.requests, requests + 1);
      } else {
        const { status, reason } = p.last();
        assert.equal(want.status === 'current' ? status : reason?.code, want.status, said());
        assert.equal(p.api.calls, calls, 'no provider call');
      }
      const passes = want.status !== 'rounds_exhausted' && !rounds.at(-1)!.red;
      assert.equal(exit, passes ? EXIT.passed : EXIT.domainBlocked, said());
    },
  };
}

// ---- The walks ----

test('a red verdict outlives moves of main, and each correction costs a unit', async (t) => {
  const w = walk(t, 3);
  await w.run('red');

  // An empty commit, while main moves elsewhere.
  w.push();
  w.land({ [elsewhere]: text(1) });
  await w.run('red');

  // Main takes one of the own files as it is: the merge changes the diff and corrects nothing.
  w.land({ [other]: text(1) });
  w.merge();
  await w.status();

  // Only the mode changes. The file that main moved since the review is no part of the delta.
  w.push({ [script]: text(1, '100755') });
  await w.status();
  await w.run('red');

  w.push({ [judged]: text(2) });
  await w.status();
  await w.run('red');

  // Round 2 followed a correction outside the judged file and still counts.
  w.push({ [other]: text(2) });
  await w.run('green');
});

test('a file changed only in its mode counts by its entry', async (t) => {
  const w = walk(t, 2, { [script]: text(0, '100755') });
  await w.run('red');

  // Main changes its text and the pull request takes that over: the diff stays the same.
  w.land({ [script]: text(1) });
  w.rebase({ [script]: text(1, '100755') });
  await w.status();
});

test('the delta starts at the newest round, and an approval stays', async (t) => {
  const w = walk(t, 3);
  await w.run('red');

  // Onto a moved main, with one own file back at its base entry and a new one.
  w.land({ [elsewhere]: text(1) });
  w.rebase({ [script]: text(0), [added]: text(1) });
  await w.status();
  await w.run('red');

  w.push({ [other]: text(2) });
  await w.status();
  await w.run('green');

  // The same kind of change after an approval, with the limit spent.
  w.push({ [other]: text(3) });
  await w.run('red');
});
