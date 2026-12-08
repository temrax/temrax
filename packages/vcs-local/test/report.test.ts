// Review reports on a local request (REQ-REVIEW-007, the single-seat part): one blob per reported
// record in the request's reports tree, bound to the request's head now.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localReportStore, openLocalVcs, REPORT_BYTES, reportChange } from '../src/local.ts';
import { fixture } from './fixture.ts';

const RECORD = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const PULL = 1;
const ref = (id: number) => `refs/temrax/reports/${id}`;

test('a report is kept as its record digest in the request reports tree; a repeat keeps the first text', async (t) => {
  const { directory, vcs, pair, git } = await fixture(t);
  await vcs.openDraft(pair);
  assert.deepEqual(await vcs.report(1, { head: pair.head, record: RECORD, body: 'first\n' }), {
    repeated: false,
  });
  assert.equal(git(['show', `${ref(1)}:${RECORD}.md`]), 'first\n');
  const tip = git(['rev-parse', ref(1)]).trim();
  assert.deepEqual(await vcs.report(1, { head: pair.head, record: RECORD, body: 'second\n' }), {
    repeated: true,
  });
  assert.equal(git(['rev-parse', ref(1)]).trim(), tip);
  assert.equal(git(['show', `${ref(1)}:${RECORD}.md`]), 'first\n');
  // A second record joins the first; a reopened adapter sees both.
  const reopened = await openLocalVcs(directory);
  const text = 'check ✓ — naïve 日本\r\nend';
  assert.deepEqual(await reopened.report(1, { head: pair.head, record: OTHER, body: text }), {
    repeated: false,
  });
  assert.equal(git(['show', `${ref(1)}:${OTHER}.md`]), text);
  assert.equal(git(['ls-tree', '--name-only', ref(1)]), `${RECORD}.md\n${OTHER}.md\n`);
  // The request itself is unchanged.
  assert.deepEqual(await vcs.read(1), { version: 1, ...pair, state: 'draft' });
});

test('a report for another head, an unknown request or a malformed report changes nothing', async (t) => {
  const { vcs, pair, git, commit } = await fixture(t);
  await assert.rejects(vcs.report(1, { head: pair.head, record: RECORD, body: 'x' }), {
    reason: 'missing_pr',
  });
  await vcs.openDraft(pair);
  const later = commit('later', pair.head);
  await assert.rejects(vcs.report(1, { head: later, record: RECORD, body: 'x' }), {
    reason: 'head_mismatch',
  });
  await assert.rejects(vcs.report(1, { head: pair.base, record: RECORD, body: 'x' }), {
    reason: 'head_mismatch',
  });
  const malformed: unknown[] = [
    null,
    'report',
    { head: pair.head, record: RECORD },
    { head: pair.head.toUpperCase(), record: RECORD, body: 'x' },
    { head: pair.head.slice(1), record: RECORD, body: 'x' },
    { head: pair.head, record: RECORD.toUpperCase(), body: 'x' },
    { head: pair.head, record: RECORD.slice(1), body: 'x' },
    { head: pair.head, record: `${RECORD}0`, body: 'x' },
    { head: pair.head, record: RECORD, body: '' },
    { head: pair.head, record: RECORD, body: 'a\uD800b' },
    { head: pair.head, record: RECORD, body: 7 },
    { head: pair.head, record: RECORD, body: 'x'.repeat(REPORT_BYTES + 1) },
  ];
  for (const report of malformed)
    await assert.rejects(
      vcs.report(1, report as never),
      { reason: 'invalid_input' },
      JSON.stringify(report)?.slice(0, 80),
    );
  for (const id of [0, -1, 1.5, Number.NaN])
    await assert.rejects(vcs.report(id, { head: pair.head, record: RECORD, body: 'x' }), {
      reason: 'invalid_input',
    });
  assert.equal(git(['for-each-ref', 'refs/temrax/reports']), '');
  // The largest text passes; its twin one byte above was refused.
  const largest = 'x'.repeat(REPORT_BYTES);
  assert.deepEqual(await vcs.report(1, { head: pair.head, record: RECORD, body: largest }), {
    repeated: false,
  });
});

test('reports of two requests stay apart; a foreign entry in a reports tree is refused', async (t) => {
  const { vcs, pair, git } = await fixture(t);
  await vcs.openDraft(pair);
  await vcs.openDraft({ ...pair, id: 2 });
  await vcs.report(1, { head: pair.head, record: RECORD, body: 'one' });
  await vcs.report(2, { head: pair.head, record: OTHER, body: 'two' });
  assert.equal(git(['ls-tree', '--name-only', ref(1)]), `${RECORD}.md\n`);
  assert.equal(git(['ls-tree', '--name-only', ref(2)]), `${OTHER}.md\n`);
  const blob = git(['hash-object', '-w', '--stdin'], 'foreign').trim();
  for (const entry of [
    `100644 blob ${blob}\tnotes.txt\n`,
    `100755 blob ${blob}\t${RECORD}.md\n`,
    `100644 blob ${blob}\t${RECORD.toUpperCase()}.md\n`,
  ]) {
    const tree = git(['mktree'], entry).trim();
    git(['update-ref', ref(1), tree]);
    await assert.rejects(vcs.report(1, { head: pair.head, record: OTHER, body: 'x' }), {
      reason: 'invalid_record',
    });
    assert.equal(git(['rev-parse', ref(1)]).trim(), tree);
  }
  // A reports ref that names a blob is no reports tree either.
  git(['update-ref', ref(1), blob]);
  await assert.rejects(vcs.report(1, { head: pair.head, record: OTHER, body: 'x' }), {
    reason: 'invalid_record',
  });
});

test('the report transaction publishes only while the request ref still names the checked state', async (t) => {
  const { vcs, pair, git, commit } = await fixture(t);
  await vcs.openDraft(pair);
  const pullRef = `refs/temrax/pulls/${PULL}`;
  const checked = git(['rev-parse', pullRef]).trim();
  const tree = git(['mktree'], '').trim();
  assert.equal(
    reportChange(pullRef, checked, ref(PULL), undefined, tree),
    `verify ${pullRef} ${checked}\ncreate ${ref(PULL)} ${tree}\n`,
  );
  assert.equal(
    reportChange(pullRef, checked, ref(PULL), 'c'.repeat(40), tree),
    `verify ${pullRef} ${checked}\nupdate ${ref(PULL)} ${tree} ${'c'.repeat(40)}\n`,
  );
  // The request moves between the check and the publication (a push to its head): Git refuses the
  // whole transaction and the reports ref is not created.
  const later = commit('later', pair.head);
  const moved = JSON.stringify({ version: 1, ...pair, head: later, state: 'draft' }) + '\n';
  const blob = git(['hash-object', '-w', '--stdin'], moved).trim();
  git(['update-ref', pullRef, git(['mktree'], `100644 blob ${blob}\tpr.json\n`).trim()]);
  assert.throws(() =>
    git(['update-ref', '--stdin'], reportChange(pullRef, checked, ref(PULL), undefined, tree)),
  );
  assert.equal(git(['for-each-ref', ref(PULL)]), '');
  // The adapter checks the moved request again: the old head is refused, the new one reported.
  await assert.rejects(vcs.report(PULL, { head: pair.head, record: RECORD, body: 'x' }), {
    reason: 'head_mismatch',
  });
  assert.deepEqual(await vcs.report(PULL, { head: later, record: RECORD, body: 'x' }), {
    repeated: false,
  });
});

test('a reports tree that names one record twice is refused, also for that record', async (t) => {
  const { vcs, pair, git } = await fixture(t);
  await vcs.openDraft(pair);
  const blob = git(['hash-object', '-w', '--stdin'], 'first').trim();
  const twice = git(
    ['mktree'],
    `100644 blob ${blob}\t${RECORD}.md\n100644 blob ${blob}\t${RECORD}.md\n`,
  ).trim();
  git(['update-ref', ref(PULL), twice]);
  for (const record of [RECORD, OTHER])
    await assert.rejects(vcs.report(PULL, { head: pair.head, record, body: 'x' }), {
      reason: 'invalid_record',
    });
  assert.equal(git(['rev-parse', ref(PULL)]).trim(), twice);
  // Its twin: the same record once is a reports tree, and reporting it again is a repeat.
  const once = git(['mktree'], `100644 blob ${blob}\t${RECORD}.md\n`).trim();
  git(['update-ref', ref(PULL), once]);
  assert.deepEqual(await vcs.report(PULL, { head: pair.head, record: RECORD, body: 'x' }), {
    repeated: true,
  });
});

test('the local report store of a platform adapter keeps the same reports tree with no request to bind', async (t) => {
  const { directory, git } = await fixture(t);
  const store = localReportStore(directory);
  // No local request exists: the platform adapter that holds it checked the head before.
  assert.deepEqual(await store.add(7, { head: 'f'.repeat(40), record: RECORD, body: 'first\n' }), {
    repeated: false,
  });
  assert.deepEqual(await store.add(7, { head: 'f'.repeat(40), record: RECORD, body: 'second\n' }), {
    repeated: true,
  });
  assert.equal(git(['show', `${ref(7)}:${RECORD}.md`]), 'first\n');
  assert.deepEqual(await store.add(7, { head: 'e'.repeat(40), record: OTHER, body: 'other\n' }), {
    repeated: false,
  });
  assert.equal(git(['ls-tree', '--name-only', ref(7)]), `${RECORD}.md\n${OTHER}.md\n`);
  assert.equal(git(['for-each-ref', 'refs/temrax/pulls']), '');
  // Its twin of form: a malformed report or number is refused and writes nothing.
  await assert.rejects(store.add(8, { head: 'f'.repeat(40), record: RECORD, body: '' }), {
    reason: 'invalid_input',
  });
  await assert.rejects(store.add(0, { head: 'f'.repeat(40), record: RECORD, body: 'x' }), {
    reason: 'invalid_input',
  });
  assert.equal(git(['for-each-ref', ref(8)]), '');
});
