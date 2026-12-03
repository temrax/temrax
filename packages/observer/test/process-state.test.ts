import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { changedGroups, checkProcessGroups, readProcessState } from '../src/index.ts';
import { git, toy } from './support/deliveries.ts';

const groups = { rules: ['RULES.md', 'rules'], prices: ['prices.json'], roles: ['roles'] };
const head = (folder: string) => git(folder, null, 'rev-parse', 'HEAD').trim();
const blob = (folder: string, path: string) =>
  git(folder, null, 'rev-parse', `HEAD:${path}`).trim();

test('a process fingerprint covers exactly the files of its group, by path and object id', async (t) => {
  const repo = toy(t);
  repo.write('2026-01-01T01:00:00Z', 'RULES.md', 'rule one\n', 'toy rules');
  repo.write('2026-01-01T01:01:00Z', 'rules/extra.md', 'rule two\n', 'toy extra rule');
  repo.write(
    '2026-01-01T01:02:00Z',
    'rules-other.md',
    'not a rule\n',
    'a neighbour, not below rules/',
  );
  repo.write('2026-01-01T01:03:00Z', 'prices.json', '{}\n', 'toy prices');
  const before = await readProcessState(repo.repository, head(repo.repository), groups);
  // By hand: SHA-256 over the sorted lines `path NUL object id LF` of the group's files.
  const expected = createHash('sha256')
    .update(
      `RULES.md\0${blob(repo.repository, 'RULES.md')}\nrules/extra.md\0${blob(repo.repository, 'rules/extra.md')}\n`,
    )
    .digest('hex');
  assert.equal(before.groups.rules, expected);
  // A group without a file has no fingerprint, never an empty one.
  assert.equal(before.groups.roles, null);
  // Only the changed group changes.
  repo.write('2026-01-01T02:00:00Z', 'rules/extra.md', 'rule two, amended\n', 'toy rule change');
  repo.write('2026-01-01T02:01:00Z', 'README.md', 'toy, amended\n', 'a change outside every group');
  const after = await readProcessState(repo.repository, head(repo.repository), groups);
  assert.deepEqual(changedGroups(before, after), ['rules']);
  assert.deepEqual(changedGroups(after, after), []);
});

test('process groups are settings with names and repository paths of a closed form', () => {
  assert.deepEqual(checkProcessGroups(groups), groups);
  for (const broken of [
    null,
    [],
    {},
    { Rules: ['RULES.md'] },
    { rules: [] },
    { rules: 'RULES.md' },
    { rules: ['/etc/passwd'] },
    { rules: ['../outside'] },
    { rules: ['docs/../outside'] },
    { rules: ['docs\\rules'] },
    { rules: ['docs/'] },
    { rules: [7] },
  ])
    assert.throws(() => checkProcessGroups(broken), TypeError, JSON.stringify(broken));
  assert.throws(
    () =>
      changedGroups(
        { commit: 'a', groups: { rules: null } },
        { commit: 'b', groups: { prices: null } },
      ),
    TypeError,
  );
});

test('a commit id of another form is refused before Git runs', async (t) => {
  const repo = toy(t);
  await assert.rejects(readProcessState(repo.repository, 'HEAD', groups), TypeError);
  await assert.rejects(readProcessState(repo.repository, '--output=x', groups), TypeError);
});
