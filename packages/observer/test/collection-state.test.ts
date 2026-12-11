// How fresh a stream's store is, read from the namespace: the newest report a collection wrote and
// the inbox records still pending. Only regular files with a real calendar time or an inbox name
// count; a folder, a link or a name that is no time is never taken for one.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readCollectionState } from '../src/index.ts';
import { settings, world } from './support/world.ts';

const stream = 'operational' as const;
const folders = (root: string) => {
  const base = join(root, '.temrax', 'observation', stream);
  const reports = join(base, 'reports');
  const inbox = join(base, 'inbox');
  mkdirSync(reports, { recursive: true });
  mkdirSync(inbox, { recursive: true });
  return { reports, inbox };
};
const inboxName = (index: number) =>
  `${'1'.repeat(16)}-1-${String(index).padStart(6, '0')}-0123456789abcdef.json`;

test('the newest report with a real time is the last collection; the inbox counts its records', (t) => {
  const root = world(t, { repository: false });
  assert.deepEqual(readCollectionState(root, settings(), stream), {
    lastReport: null,
    pendingInbox: 0,
  });
  const { reports, inbox } = folders(root);
  writeFileSync(join(reports, '20300102T030405123Z.json'), '{}');
  writeFileSync(join(reports, '20300101T000000000Z.json'), '{}');
  writeFileSync(join(inbox, inboxName(1)), '{}\n');
  writeFileSync(join(inbox, inboxName(2)), '{}\n');
  assert.deepEqual(readCollectionState(root, settings(), stream), {
    lastReport: '2030-01-02T03:04:05.123Z',
    pendingInbox: 2,
  });
});

test('a folder, or a name that is no calendar time, is no report and no inbox record', (t) => {
  const root = world(t, { repository: false });
  const { reports, inbox } = folders(root);
  writeFileSync(join(reports, '20300102T030405123Z.json'), '{}');
  // A folder named like a later report, and file names that are no calendar time.
  mkdirSync(join(reports, '20391231T235959000Z.json'));
  writeFileSync(join(reports, '99999999T999999999Z.json'), '{}');
  writeFileSync(join(reports, '20300230T000000000Z.json'), '{}');
  writeFileSync(join(reports, '20300102T250000000Z.json'), '{}');
  // A folder named like an inbox record.
  mkdirSync(join(inbox, inboxName(1)));
  assert.deepEqual(readCollectionState(root, settings(), stream), {
    lastReport: '2030-01-02T03:04:05.123Z',
    pendingInbox: 0,
  });
});
