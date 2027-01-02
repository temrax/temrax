// V1.506: explicit user-invoked `temrax clean` previews and removes only known old redundant
// Temrax files in `<home>/.temrax` while preserving the last successful collection, newest report
// pair, unknown user files, proofs, observation journals, verification evidence, keys, and jobs.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { observationDefaults } from '@temrax/core/observation';
import { lastSuccessfulCollection } from '@temrax/observer';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf, realHome } from '../src/places.ts';
import { verifyPlaces } from '../src/verify-plan.ts';
import { makeHost } from './support/world.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const HEX64_A = 'a'.repeat(64);
const HEX64_B = 'b'.repeat(64);
const HEX40_C = 'c'.repeat(40);

function writeAged(path: string, content: string, mtimeMs: number): void {
  writeFileSync(path, content, 'utf8');
  utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
}

test('temrax clean keeps last successful collection behind a newer refusal, keeps user notes, and removes only known superseded files', async (t) => {
  const nowMs = Date.UTC(2027, 0, 2, 12, 0, 0);
  const sepMs = Date.UTC(2026, 8, 1, 0, 0, 0);
  const oct1Ms = Date.UTC(2026, 9, 1, 0, 0, 0);
  const oct3Ms = Date.UTC(2026, 9, 3, 0, 0, 0);
  const freshMs = nowMs - 5 * DAY_MS;

  const { home, host, lines } = makeHost(t);
  const clockedHost = { ...host, now: () => new Date(nowMs) };
  const places = placesOf(realHome(home));
  const verify = verifyPlaces(places.state);

  // 1. Observation stream: superseded Sep 1 collected pair (reclaimable), Oct 1 last successful
  //    collected pair (MUST STAY!), Oct 3 newer refused pair (MUST STAY!), user `release-notes.md`
  //    (MUST STAY!), and journal (MUST STAY!).
  const obsRoot = join(places.state, 'observation', 'proj-1');
  const stream = join(obsRoot, '.temrax', 'observation', 'operational');
  const reportsDir = join(stream, 'reports');
  const journalDir = join(stream, 'journal');
  mkdirSync(reportsDir, { recursive: true });
  mkdirSync(journalDir, { recursive: true });

  const supersededJson = join(reportsDir, '20260901T000000000Z.json');
  const supersededMd = join(reportsDir, '20260901T000000000Z.md');
  const lastOkJson = join(reportsDir, '20261001T000000000Z.json');
  const lastOkMd = join(reportsDir, '20261001T000000000Z.md');
  const newerRefusedJson = join(reportsDir, '20261003T000000000Z.json');
  const newerRefusedMd = join(reportsDir, '20261003T000000000Z.md');
  const userNotes = join(reportsDir, 'release-notes.md');
  const journalFile = join(journalDir, '000001.jsonl');

  writeAged(
    supersededJson,
    JSON.stringify({
      observedAt: '2026-09-01T00:00:00.000Z',
      stream: 'operational',
      run: { collect: 'collected' },
    }),
    sepMs,
  );
  writeAged(supersededMd, 'sep report', sepMs);
  writeAged(
    lastOkJson,
    JSON.stringify({
      observedAt: '2026-10-01T00:00:00.000Z',
      stream: 'operational',
      run: { collect: 'collected' },
    }),
    oct1Ms,
  );
  writeAged(lastOkMd, 'oct 1 report', oct1Ms);
  writeAged(
    newerRefusedJson,
    JSON.stringify({
      observedAt: '2026-10-03T00:00:00.000Z',
      stream: 'operational',
      run: { collect: 'refused' },
    }),
    oct3Ms,
  );
  writeAged(newerRefusedMd, 'oct 3 refused', oct3Ms);
  writeAged(userNotes, 'my own release notes', sepMs);
  writeAged(journalFile, '{"event":"delivery"}\n', sepMs);

  const obsSettings = observationDefaults;
  assert.equal(
    lastSuccessfulCollection(obsRoot, obsSettings, 'operational'),
    '2026-10-01T00:00:00.000Z',
  );

  // 2. Session marks: 1 known old SHA-256 mark (reclaimable), 1 fresh (kept), 1 foreign file (kept).
  mkdirSync(places.sessionMarks, { recursive: true });
  const oldMark = join(places.sessionMarks, `${HEX64_A}.json`);
  const freshMark = join(places.sessionMarks, `${HEX64_B}.json`);
  const foreignMark = join(places.sessionMarks, 'custom-notes.json');
  writeAged(oldMark, '{"session":"old"}', oct1Ms);
  writeAged(freshMark, '{"session":"fresh"}', freshMs);
  writeAged(foreignMark, '{"mine":true}', sepMs);

  // 3. Verify notes (criteria + ended): known SHA/commit filenames reclaimable, foreign kept.
  const criteriaDir = join(verify.root, 'criteria');
  const endedDir = join(verify.root, 'ended');
  mkdirSync(criteriaDir, { recursive: true });
  mkdirSync(endedDir, { recursive: true });
  const oldCriteria = join(criteriaDir, HEX64_A);
  const oldEnded = join(endedDir, `${HEX40_C}.json`);
  writeAged(oldCriteria, '2026-10-01T00:00:00Z', oct1Ms);
  writeAged(oldEnded, '{"outcome":"passed"}', oct1Ms);

  // 4. Failed helper build (reclaimable) vs healthy helper version (kept).
  const helpersDir = join(places.root, 'helpers', 'win32-x64');
  const failedHelper = join(helpersDir, 'failed-1.6.0');
  const goodHelper = join(helpersDir, 'abc123');
  mkdirSync(failedHelper, { recursive: true });
  mkdirSync(goodHelper, { recursive: true });
  writeAged(join(failedHelper, 'log.txt'), 'build failed', oct1Ms);
  utimesSync(failedHelper, new Date(oct1Ms), new Date(oct1Ms));
  writeAged(join(goodHelper, 'keeper.py'), 'ok', oct1Ms);

  // 5. Protected proofs, verification evidence, router results, keys, and active job dir (NEVER deleted).
  const evidenceFile = join(verify.evidence, 'ab', 'abcdef');
  const verifyResult = join(verify.results, 'run-1', 'verify-result.json');
  const routerResult = join(places.routerResults, 'job-1', 'result.json');
  const activeJob = join(
    verify.jobRoot,
    'aaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-cccccccccccccccc',
    'adapter',
    'generation-1',
    'request',
  );
  mkdirSync(join(verify.evidence, 'ab'), { recursive: true });
  mkdirSync(join(verify.results, 'run-1'), { recursive: true });
  mkdirSync(join(places.routerResults, 'job-1'), { recursive: true });
  mkdirSync(
    join(
      verify.jobRoot,
      'aaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-cccccccccccccccc',
      'adapter',
      'generation-1',
    ),
    { recursive: true },
  );
  writeAged(places.keyFile, 'OPENAI_API_KEY=\n', sepMs);
  writeAged(evidenceFile, '{"green":"digest"}', sepMs);
  writeAged(verifyResult, '{"verdict":"passed"}', sepMs);
  writeAged(routerResult, '{"verdict":"approved"}', sepMs);
  writeAged(activeJob, 'active-request', sepMs);

  // Preview mode deletes nothing and counts only the 6 safe superseded Temrax items.
  assert.equal(await run(['clean'], clockedHost), EXIT.passed);
  const preview = JSON.parse(lines.at(-1)!);
  assert.equal(preview.mode, 'preview');
  assert.equal(preview.reclaimable.files, 6);
  assert.equal(preview.removed.files, 0);
  assert.match(preview.message, /temrax clean --apply/u);
  assert.equal(existsSync(supersededJson), true);

  // Apply mode removes only the 6 safe superseded items.
  assert.equal(await run(['clean', '--apply'], clockedHost), EXIT.passed);
  const applied = JSON.parse(lines.at(-1)!);
  assert.equal(applied.mode, 'apply');
  assert.equal(applied.removed.files, 6);
  assert.equal(existsSync(supersededJson), false);
  assert.equal(existsSync(supersededMd), false);
  assert.equal(existsSync(oldMark), false);
  assert.equal(existsSync(oldCriteria), false);
  assert.equal(existsSync(oldEnded), false);
  assert.equal(existsSync(failedHelper), false);

  // Last successful collection, newer refused pair, user notes, foreign files, proofs, journals, keys, jobs stay!
  assert.equal(existsSync(lastOkJson), true);
  assert.equal(existsSync(lastOkMd), true);
  assert.equal(existsSync(newerRefusedJson), true);
  assert.equal(existsSync(newerRefusedMd), true);
  assert.equal(readFileSync(userNotes, 'utf8'), 'my own release notes');
  assert.equal(existsSync(foreignMark), true);
  assert.equal(
    lastSuccessfulCollection(obsRoot, obsSettings, 'operational'),
    '2026-10-01T00:00:00.000Z',
  );
  assert.equal(existsSync(freshMark), true);
  assert.equal(existsSync(join(goodHelper, 'keeper.py')), true);
  assert.equal(existsSync(journalFile), true);
  assert.equal(existsSync(evidenceFile), true);
  assert.equal(existsSync(verifyResult), true);
  assert.equal(existsSync(routerResult), true);
  assert.equal(existsSync(places.keyFile), true);
  assert.equal(existsSync(activeJob), true);
});

test('temrax clean refuses invalid options and a symlinked ~/.temrax without touching disk', async (t) => {
  const { root, home, host, lines } = makeHost(t);
  assert.equal(await run(['clean', '--older-than', '0'], host), EXIT.refused);
  assert.equal(JSON.parse(lines.at(-1)!).refusal, 'invalid_option');

  assert.equal(await run(['clean', '--older-than', '-5'], host), EXIT.refused);
  assert.equal(JSON.parse(lines.at(-1)!).refusal, 'invalid_option');

  assert.equal(await run(['clean', 'extra'], host), EXIT.refused);
  assert.equal(JSON.parse(lines.at(-1)!).refusal, 'invalid_option');

  // Symlinked `~/.temrax` is refused and its target is untouched.
  const outside = join(root, 'outside-temrax');
  const sentinel = join(outside, 'state', 'session-marks', `${HEX64_A}.json`);
  mkdirSync(join(outside, 'state', 'session-marks'), { recursive: true });
  writeAged(sentinel, '{"keep":true}', Date.UTC(2020, 0, 1));
  const temraxLink = join(realHome(home), '.temrax');
  rmSync(temraxLink, { recursive: true, force: true });
  symlinkSync(outside, temraxLink, process.platform === 'win32' ? 'junction' : 'dir');

  assert.equal(await run(['clean', '--apply'], host), EXIT.refused);
  assert.equal(JSON.parse(lines.at(-1)!).refusal, 'state_refused');
  assert.equal(readFileSync(sentinel, 'utf8'), '{"keep":true}');
});
