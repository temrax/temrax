import assert from 'node:assert/strict';
import { isAbsolute, join, relative } from 'node:path';
import { test } from 'node:test';
import { executionDefaults, slotStateLocation } from '@temrax/core/execution';
import { placesOf } from '../src/places.ts';

// True when `inner` equals `outer` or lies below it.
function within(outer: string, inner: string): boolean {
  const path = relative(outer, inner);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

test("T4: the slot state location never meets the CLI's job directories or checkouts", () => {
  const places = placesOf(join('toy-home'));
  const jobs = [
    places.gitJobDirectory,
    places.nativeJobDirectory,
    join(places.state, 'slots'),
    places.checkouts,
  ];
  for (const name of [
    executionDefaults.slots.stateDir,
    'slots',
    'git',
    'native',
    'checkouts',
    'state',
  ]) {
    const location = slotStateLocation(places.state, name);
    assert.ok(within(places.state, location), location);
    for (const job of jobs) {
      assert.equal(within(job, location), false, `${location} inside ${job}`);
      assert.equal(within(location, job), false, `${job} inside ${location}`);
    }
    assert.equal(within(location, places.keyFile), false);
  }
});
