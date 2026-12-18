import assert from 'node:assert/strict';
import test from 'node:test';
import { clientAnswers } from '../src/recordings.ts';
import { clients, start, stop } from './support/interruption-oracle.ts';
import { replayStart, replayStop } from './support/slot-replay.ts';

for (const client of clients) {
  const request = clientAnswers(client);
  test(client + ' recovers a reserved start without duplicating the job', async (t) => {
    for (const cut of ['interrupted', 'uninterrupted'] as const) {
      assert.deepEqual(await replayStart(t, request, cut), start[cut]);
    }
  });

  test(client + ' frees the lane only after a confirmed STOP', async (t) => {
    for (const proof of ['confirmed', 'unconfirmed'] as const) {
      assert.deepEqual(await replayStop(t, request, proof), stop[proof]);
    }
  });
}
