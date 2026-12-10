// The read confinement of the Codex CLI in a job, its credential deny list and the qualification
// age, as `route` composes them from the resolved configuration. Invented homes and logins below
// the test's own temporary folder; no process.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { placesOf } from '../src/places.ts';
import { codexJobSettings, credentialFiles } from '../src/route.ts';
import type { ClientSettings } from '../src/providers.ts';

function home(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'temrax-job-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const v4 = (router: Record<string, unknown>) =>
  resolveConfig({ project: JSON.stringify({ schemaVersion: 4, router }) });

test('strict and 7 days unless the configuration says otherwise', (t) => {
  const root = home(t);
  const settings: ClientSettings = { launcher: 'native', codexHome: join(root, 'codex-home') };
  const places = placesOf(root);
  assert.deepEqual(codexJobSettings(resolveConfig({}), root, places, settings), {
    confinement: { kind: 'strict' },
    maxAgeDays: 7,
  });
  assert.deepEqual(
    codexJobSettings(
      v4({ readConfinement: 'strict', qualificationMaxAgeDays: 2 }),
      root,
      places,
      settings,
    ),
    { confinement: { kind: 'strict' }, maxAgeDays: 2 },
  );
  const loose = codexJobSettings(v4({ readConfinement: 'non-strict' }), root, places, settings);
  assert.equal(loose.confinement.kind, 'non-strict');
  assert.deepEqual(
    loose.confinement.kind === 'non-strict' ? loose.confinement.credentials : [],
    credentialFiles(root, places, settings),
  );
});

test('the deny list names every credential file, present or not; the job precheck judges them', (t) => {
  const root = home(t);
  const places = placesOf(root);
  const elsewhere: ClientSettings = { launcher: 'native', codexHome: join(root, 'codex-home') };
  const all = [
    places.keyFile,
    join(root, 'codex-home', 'auth.json'),
    join(root, '.codex', 'auth.json'),
    join(root, '.claude', '.credentials.json'),
  ];
  // Nothing is looked up here: absent files are named as well.
  assert.deepEqual(credentialFiles(root, places, elsewhere), all);
  for (const file of [
    join(root, '.codex', 'auth.json'),
    join(root, '.claude', '.credentials.json'),
  ]) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, 'invented');
  }
  assert.deepEqual(credentialFiles(root, places, elsewhere), all);
  // The user's own Codex home as the job's: named once.
  const own: ClientSettings = { launcher: 'native', codexHome: join(root, '.codex') };
  assert.deepEqual(credentialFiles(root, places, own), [
    places.keyFile,
    join(root, '.codex', 'auth.json'),
    join(root, '.claude', '.credentials.json'),
  ]);
});
