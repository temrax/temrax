import assert from 'node:assert/strict';
import test from 'node:test';
import { executionRecordText, readExecutionRecord } from '@temrax/verify';
import { desktopPlatform } from '../src/verify.ts';

test('a Mac execution is local to its OS version, mechanism and desktop domain', () => {
  const platform = desktopPlatform('26.7.3', 501);
  assert.equal(platform, 'darwin-26_7_3-launchd-coalition-gui-501');
  assert.notEqual(desktopPlatform('26.7.4', 501), platform);
  assert.notEqual(desktopPlatform('26.7.3', 502), platform);
  const environment = {
    platform,
    arch: 'arm64',
    host: 'b'.repeat(64),
    helper: { path: 'toy/keeper', sha256: 'a'.repeat(64) },
    policy: null,
  };
  const text = executionRecordText({
    schemaVersion: 2,
    inputs: null,
    kind: 'verify-execution',
    dispatch: 'c'.repeat(64),
    outcome: 'ended',
    exit: 0,
    failure: null,
    jobDirectory: 'free',
    cancel: null,
    tree: 'intact',
    environment,
    endedAt: '2026-12-01T00:00:00.000Z',
  });
  assert.deepEqual(readExecutionRecord(text).environment, environment);
  for (const version of ['', '26beta', '26.3 macOS', '26.3.1.5'])
    assert.throws(() => desktopPlatform(version, 501));
  for (const uid of [0, -1, 1.7, NaN]) assert.throws(() => desktopPlatform('26', uid));
});
