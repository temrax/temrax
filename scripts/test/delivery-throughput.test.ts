// When the controller would have submitted a package at the earliest, against what really happened.
// The recorded row is of 28 December 2026. Every expected time and second is worked out by hand from
// the public run records: a successor waits for the end of the audit of the one before it.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { run } from '../delivery-controller/main.ts';
import { ControllerRefusal } from '../delivery-controller/model.ts';
import { padded } from '../delivery-controller/pilot.ts';
import { compare, readTimeline, type Passage } from '../delivery-controller/throughput.ts';

const RECORDED = new URL('./support/delivery-timeline.json', import.meta.url);
const recorded = () => readTimeline(readFileSync(RECORDED, 'utf8'));
const at = (time: string) => `2026-12-28T${time}Z`;

const FIRST: Passage = {
  pullRequest: 1,
  head: padded('1a'),
  branch: 'claude/first',
  handedOver: true,
  readyAt: at('10:00:00'),
  queuedAt: at('10:01:00'),
  startedAt: at('10:02:00'),
  commit: padded('1b'),
  endedAt: at('10:12:00'),
  end: 'landed',
  auditedAt: at('10:14:00'),
  audit: 'green',
};
const SECOND: Passage = {
  ...FIRST,
  pullRequest: 2,
  head: padded('2a'),
  branch: 'codex/second',
  readyAt: at('10:05:00'),
  queuedAt: at('10:06:00'),
  startedAt: at('10:12:20'),
  commit: padded('2b'),
  endedAt: null,
  end: null,
  auditedAt: null,
  audit: null,
};
const transition = (first: Partial<Passage> = {}, second: Partial<Passage> = {}) =>
  compare([
    { ...FIRST, ...first },
    { ...SECOND, ...second },
  ]).transitions[0];

test('the recorded row: three successors were 98, 99 and 89 seconds ahead of the audit', () => {
  const { transitions, foreign } = compare(recorded());
  assert.deepEqual(
    transitions.map(({ from, to, readyAt, startedAt, earliestAt, laterBy, lateFor }) => [
      `${from} ${to}`,
      ...[readyAt, startedAt, earliestAt].map((time) => time?.slice(11, 19)),
      laterBy,
      lateFor,
    ]),
    [
      ['749 750', '14:43:47', '15:08:49', '15:10:27', 98, ['audit_pending']],
      ['750 742', '14:44:28', '15:18:46', '15:20:25', 99, ['audit_pending']],
      ['742 751', '14:53:15', '15:28:18', '15:29:47', 89, ['audit_pending']],
    ],
  );
  assert.equal(
    transitions.reduce((sum, { overlap }) => sum + overlap!, 0),
    286,
  );
  assert.deepEqual(foreign, []);
});

test('the rules that hold a ready successor are named with their time', () => {
  assert.deepEqual(transition()!.held, [
    {
      reasons: ['queue_busy', 'submission_in_flight'],
      from: at('10:05:00'),
      to: at('10:12:00'),
    },
    { reasons: ['audit_pending'], from: at('10:12:00'), to: at('10:14:00') },
  ]);
});

test('a successor that is ready only after the audit is held by no rule', () => {
  const late = { readyAt: at('10:20:00'), queuedAt: at('10:21:00'), startedAt: at('10:21:20') };
  const { earliestAt, laterBy, lateFor, held, overlap } = transition({}, late)!;
  assert.deepEqual([earliestAt, laterBy, lateFor, held, overlap], [at('10:20:00'), -80, [], [], 0]);
});

test('behind a red audit nothing is submitted; its twin behind a green one is', () => {
  const red = transition({ audit: 'red' })!;
  assert.deepEqual(
    [red.earliestAt, red.laterBy, red.lateFor],
    [null, null, ['audit_pending', 'audit_red']],
  );
  assert.equal(transition()!.earliestAt, at('10:14:00'));
});

test('behind a dropped group the next one goes at once, on the base that was audited before', () => {
  const dropped = transition({ end: 'dropped', auditedAt: null, audit: null })!;
  assert.deepEqual(
    [dropped.earliestAt, dropped.laterBy, dropped.lateFor],
    [at('10:12:00'), -20, []],
  );
});

test('an audit that has not ended leaves the earliest time open', () => {
  const { earliestAt, lateFor, overlap } = transition({ auditedAt: null, audit: null })!;
  assert.deepEqual([earliestAt, lateFor, overlap], [null, ['audit_pending'], null]);
});

test('an entry that nobody handed over is shown apart and stops the controller', () => {
  const answer = compare([
    { ...FIRST, handedOver: false },
    SECOND,
    { ...SECOND, pullRequest: 3, head: padded('3a'), commit: null, startedAt: null },
  ]);
  assert.deepEqual(answer.foreign, [
    {
      pullRequest: 1,
      branch: 'claude/first',
      queuedAt: at('10:01:00'),
      endedAt: at('10:12:00'),
      stops: 'foreign_queue_entry',
    },
  ]);
  // Neither the way into it nor the way out of it counts as a transition of the controller.
  assert.deepEqual(
    answer.transitions.map(({ from, to }) => [from, to]),
    [[2, 3]],
  );
});

test('a timeline is read exactly; one wrong field refuses it', () => {
  const text = (change: object) =>
    JSON.stringify({ version: 1, passages: [{ ...FIRST, ...change }] });
  assert.deepEqual(readTimeline(text({})), [FIRST]);
  for (const change of [
    { readyAt: '10:00' },
    { head: 'abc' },
    { end: 'merged' },
    { handedOver: 'yes' },
    { extra: 1 },
    { endedAt: null },
    { auditedAt: null },
    { startedAt: at('10:20:00') },
  ])
    assert.throws(
      () => readTimeline(text(change)),
      (error) => error instanceof ControllerRefusal && error.code === 'timeline_invalid',
      JSON.stringify(change),
    );
});

test('the command prints the row with its sum and says that nothing was submitted', () => {
  const folder = mkdtempSync(join(tmpdir(), 'throughput-'));
  try {
    const file = join(folder, 'timeline.json');
    writeFileSync(file, readFileSync(RECORDED));
    const lines: string[] = [];
    assert.equal(
      run(['throughput', '--file', file], (line) => lines.push(line)),
      0,
    );
    assert.ok(
      lines.includes(
        '| #749 → #750 | 14:43:47 | 14:45:35 | 15:08:49 | 15:10:27 | +98 s: audit_pending | 98 s |',
      ),
      lines.join('\n'),
    );
    assert.ok(lines.includes('3 transitions, 3 with a known earliest time: 286 s later in sum'));
    assert.match(lines.at(-1)!, /nothing was submitted$/u);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
