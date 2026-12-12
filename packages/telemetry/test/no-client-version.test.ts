// REQ-OBS-018: a client version is an attribute only and never decides what is read. So no source
// that reads or collects telemetry names a client version: no file of the telemetry and observer
// sources, nor the observe command, holds a literal of a release version.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const packages = new URL('../../', import.meta.url);
const files = [
  ...['telemetry/src/', 'observer/src/'].flatMap((folder) =>
    readdirSync(new URL(folder, packages))
      .filter((name) => name.endsWith('.ts'))
      .map((name) => `${folder}${name}`),
  ),
  'cli/src/observe.ts',
  'cli/src/observe-hook.ts',
];
// A release version as clients write it: three or more dotted numbers, with or without a suffix.
const releaseVersion = /(?<![\w.])\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(?![\w.])/u;

test('no telemetry or observer source and not the observe command names a client version', () => {
  assert.ok(files.length > 20);
  const named = files.filter((file) =>
    releaseVersion.test(readFileSync(new URL(file, packages), 'utf8')),
  );
  assert.deepEqual(named, []);
});

test('twin: the search finds a client version wherever a source would name one', () => {
  for (const text of [
    "const versions = ['2.1.334'];",
    'cli_version === "0.171.0-alpha.13.2"',
    'see 10.20.30 for the format',
  ])
    assert.ok(releaseVersion.test(text), text);
  for (const text of ["schemaVersion: '1'", 'formatVersions: [2]', 'version 2.1', 'v1.2'])
    assert.ok(!releaseVersion.test(text), text);
});
