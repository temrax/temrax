// From which day on the sessions of a project are read. Every date and name is invented.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { readMainLine, readSetupDay } from '../src/index.ts';
import { git, MAIN, toy } from './support/deliveries.ts';

const CONFIG = 'temrax.config.json';
const NOW = Date.parse('2026-06-01T00:00:00Z');
const at = (day: string) => `2026-${day}T12:00:00Z`;

/** A project that began on 1 January and got its configuration on the main line on 1 March. */
function setUp(t: TestContext) {
  const repo = toy(t);
  const { repository } = repo;
  repo.write(at('02-01'), 'own.txt', 'own\n', 'Work from before');
  const old = repo.worktree('old', 'toy/old', at('02-02'));
  repo.commitIn(old, at('02-03'), 'old.txt', 'old\n', 'Begun before the setup');
  repo.write(at('03-01'), CONFIG, '{}\n', 'Set up');
  const head = (folder: string) => git(folder, null, 'rev-parse', 'HEAD').trim();
  const day = async (
    input: Partial<Parameters<typeof readSetupDay>[1]> = {},
    from = repository,
  ) => {
    const { line } = await readMainLine(from, { main: MAIN, idPattern: null });
    const found = await readSetupDay(from, { line, marks: [], heads: [], now: NOW, ...input });
    return found && [found.setUpAt, found.since].map((time) => time.slice(5, 16));
  };
  return { ...repo, old, head, day };
}

test('the day before the setup counts, and an earlier command moves it back', async (t) => {
  const { repository, write, day } = setUp(t);
  assert.deepEqual(await day(), ['03-01T12:00', '02-28T12:00']);
  // Whatever became of the configuration later, the project had Temrax since then.
  git(repository, at('03-02'), 'rm', '--quiet', CONFIG);
  git(repository, at('03-02'), 'commit', '--quiet', '--no-gpg-sign', '-m', 'Take it out');
  write(at('04-01'), CONFIG, '{"schemaVersion":2}\n', 'Set up again');
  assert.deepEqual(await day(), ['03-01T12:00', '02-28T12:00']);
  // Who comes from 1.0.0 has a mark from the day of the upgrade only.
  const marks = ['05-01', '05-02'].map((when) => Date.parse(at(when)));
  assert.deepEqual(await day({ marks }), ['03-01T12:00', '02-28T12:00']);
  const early = [...marks, Date.parse(at('02-27'))];
  assert.deepEqual(await day({ marks: early }), ['02-27T12:00', '02-26T12:00']);
});

test('a change that landed since the setup counts from its first commit on', async (t) => {
  const { repository, old, head, day, squash } = setUp(t);
  const change = { pullRequest: 7, head: head(old) };
  // An open branch that nobody delivered moves nothing.
  assert.deepEqual(await day(), ['03-01T12:00', '02-28T12:00']);
  // The gate decided about it.
  assert.deepEqual(await day({ heads: [change] }), ['03-01T12:00', '02-02T12:00']);
  // It landed as a squash, and only its head says when it began.
  const landing = squash('toy/old', at('03-05'), 'Land it (#7)');
  assert.deepEqual(await day(), ['03-01T12:00', '02-28T12:00']);
  assert.deepEqual(await day({ heads: [{ ...change, landing }] }), ['03-01T12:00', '02-02T12:00']);
  // One that landed before the setup does not count, and neither does a head that Git does not have.
  const before = git(repository, null, 'rev-parse', `${landing}~2`).trim();
  assert.deepEqual(await day({ heads: [{ ...change, landing: before }] }), [
    '03-01T12:00',
    '02-28T12:00',
  ]);
  const missing = { pullRequest: 8, head: 'f'.repeat(40) };
  assert.deepEqual(await day({ heads: [missing] }), ['03-01T12:00', '02-28T12:00']);
});

test('a merge brings the first commit of its branch, by the clock of its author', async (t) => {
  const { repository, folder, day } = setUp(t);
  const other = `${folder}/other`;
  git(repository, null, 'worktree', 'add', '--quiet', '-b', 'toy/other', other, 'main~1');
  // Written in January, and rebased in April.
  const words = ['--quiet', '--no-gpg-sign', '--allow-empty', '--date', at('01-20')];
  git(other, at('04-01'), 'commit', ...words, '-m', 'Work of the winter');
  git(repository, at('04-02'), 'merge', '--quiet', '--no-ff', '-m', 'Bring it', 'toy/other');
  assert.deepEqual(await day(), ['03-01T12:00', '01-19T12:00']);
});

test('without a sign of the setup, or with a wrong clock, every session is read', async (t) => {
  const { repository, folder, write, day } = setUp(t);
  assert.equal(await day({ now: Date.parse(at('02-20')) }), null);
  // The oldest commit of a shallow clone holds what others brought long before.
  write(at('03-02'), 'more.txt', 'more\n', 'More');
  const shallow = `${folder}/shallow`;
  const part = ['--depth=2', '--branch=main', `file://${repository}`];
  git(folder, null, 'clone', '--quiet', ...part, shallow);
  assert.equal(await day({}, shallow), null);
  assert.equal(await day({ marks: [Date.parse(at('05-01'))] }, shallow), null);
  const plain = toy(t);
  assert.equal(await day({ marks: [Date.parse(at('05-01'))] }, plain.repository), null);
});
