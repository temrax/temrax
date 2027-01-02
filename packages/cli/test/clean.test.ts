// V1.506: explicit user-invoked `temrax clean` previews and removes old redundant files in
// `<home>/.temrax` while preserving proofs, observation journals, verification evidence, keys,
// newest reports, and active job folders.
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
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf, realHome } from '../src/places.ts';
import { verifyPlaces } from '../src/verify-plan.ts';
import { makeHost } from './support/world.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

function writeAged(path: string, content: string, mtimeMs: number): void {
  writeFileSync(path, content, 'utf8');
  utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
}

test('temrax clean previews by default, removes only safe old files with --apply, and keeps proofs, journals, newest reports, and keys', async (t) => {
  const nowMs = Date.UTC(2027, 0, 2, 12, 0, 0);
  const oldMs = nowMs - 45 * DAY_MS;
  const olderMs = nowMs - 60 * DAY_MS;
  const freshMs = nowMs - 5 * DAY_MS;

  const { home, host, lines } = makeHost(t);
  const clockedHost = { ...host, now: () => new Date(nowMs) };
  const places = placesOf(realHome(home));
  const verify = verifyPlaces(places.state);

  // 1. Observation stream: 2 old reports + 1 newest old report (must stay!) + 1 journal (must stay!).
  const stream = join(
    places.state,
    'observation',
    'proj-1',
    '.temrax',
    'observation',
    'operational',
  );
  const reportsDir = join(stream, 'reports');
  const journalDir = join(stream, 'journal');
  mkdirSync(reportsDir, { recursive: true });
  mkdirSync(journalDir, { recursive: true });
  const oldMd = join(reportsDir, '2026-11-01T00-00-00.000Z.md');
  const newestOldMd = join(reportsDir, '2026-11-18T00-00-00.000Z.md');
  const oldJson = join(reportsDir, '2026-11-01T00-00-00.000Z.json');
  const newestOldJson = join(reportsDir, '2026-11-18T00-00-00.000Z.json');
  const journalFile = join(journalDir, '000001.jsonl');
  writeAged(oldMd, 'old-report-md', olderMs);
  writeAged(newestOldMd, 'newest-report-md', oldMs);
  writeAged(oldJson, '{"old":true}', olderMs);
  writeAged(newestOldJson, '{"newest":true}', oldMs);
  writeAged(journalFile, '{"event":"delivery"}\n', olderMs);

  // 2. Session marks: 1 old (reclaimable), 1 fresh (kept).
  mkdirSync(places.sessionMarks, { recursive: true });
  const oldMark = join(places.sessionMarks, 'old-mark.json');
  const freshMark = join(places.sessionMarks, 'fresh-mark.json');
  writeAged(oldMark, '{"session":"old"}', oldMs);
  writeAged(freshMark, '{"session":"fresh"}', freshMs);

  // 3. Verify notes (criteria + ended): old reclaimable, fresh kept.
  const criteriaDir = join(verify.root, 'criteria');
  const endedDir = join(verify.root, 'ended');
  mkdirSync(criteriaDir, { recursive: true });
  mkdirSync(endedDir, { recursive: true });
  const oldCriteria = join(criteriaDir, 'note-1');
  const oldEnded = join(endedDir, 'run-1.json');
  writeAged(oldCriteria, '2026-11-01T00:00:00Z', oldMs);
  writeAged(oldEnded, '{"outcome":"passed"}', oldMs);

  // 4. Failed helper build (reclaimable) vs healthy helper version (kept).
  const helpersDir = join(places.root, 'helpers', 'win32-x64');
  const failedHelper = join(helpersDir, 'failed-1.6.0');
  const goodHelper = join(helpersDir, 'abc123');
  mkdirSync(failedHelper, { recursive: true });
  mkdirSync(goodHelper, { recursive: true });
  writeAged(join(failedHelper, 'log.txt'), 'build failed', oldMs);
  utimesSync(failedHelper, new Date(oldMs), new Date(oldMs));
  writeAged(join(goodHelper, 'keeper.py'), 'ok', oldMs);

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
  writeAged(places.keyFile, 'OPENAI_API_KEY=\n', olderMs);
  writeAged(evidenceFile, '{"green":"digest"}', olderMs);
  writeAged(verifyResult, '{"verdict":"passed"}', olderMs);
  writeAged(routerResult, '{"verdict":"approved"}', olderMs);
  writeAged(activeJob, 'active-request', olderMs);

  // Preview mode deletes nothing and reports exact reclaimable + kept breakdown.
  assert.equal(await run(['clean'], clockedHost), EXIT.passed);
  const preview = JSON.parse(lines.at(-1)!);
  assert.equal(preview.command, 'clean');
  assert.equal(preview.mode, 'preview');
  assert.equal(preview.olderThanDays, 30);
  assert.equal(preview.reclaimable.files, 6);
  assert.equal(preview.removed.files, 0);
  assert.ok(preview.kept.files >= 4);
  assert.ok(preview.kept.categories.observationJournals.bytes > 0);
  assert.ok(preview.kept.categories.verifyEvidence.bytes > 0);
  assert.ok(preview.kept.categories.verifyResults.bytes > 0);
  assert.ok(preview.kept.categories.routerResults.bytes > 0);
  assert.match(preview.message, /temrax clean --apply/u);
  assert.match(preview.message, /Proofs, observation journals, verification evidence/u);
  assert.equal(existsSync(oldMd), true);
  assert.equal(existsSync(oldMark), true);
  assert.equal(existsSync(failedHelper), true);

  // Apply mode removes only the 6 safe old items and preserves everything else.
  assert.equal(await run(['clean', '--apply'], clockedHost), EXIT.passed);
  const applied = JSON.parse(lines.at(-1)!);
  assert.equal(applied.mode, 'apply');
  assert.equal(applied.removed.files, 6);
  assert.equal(existsSync(oldMd), false);
  assert.equal(existsSync(oldJson), false);
  assert.equal(existsSync(oldMark), false);
  assert.equal(existsSync(oldCriteria), false);
  assert.equal(existsSync(oldEnded), false);
  assert.equal(existsSync(failedHelper), false);

  // Newest report pair, fresh mark, healthy helper, proofs, journals, keys, and active jobs stay untouched.
  assert.equal(existsSync(newestOldMd), true);
  assert.equal(existsSync(newestOldJson), true);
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
  const sentinel = join(outside, 'state', 'session-marks', 'keep.json');
  mkdirSync(join(outside, 'state', 'session-marks'), { recursive: true });
  writeAged(sentinel, '{"keep":true}', Date.UTC(2020, 0, 1));
  const temraxLink = join(realHome(home), '.temrax');
  rmSync(temraxLink, { recursive: true, force: true });
  symlinkSync(outside, temraxLink, process.platform === 'win32' ? 'junction' : 'dir');

  assert.equal(await run(['clean', '--apply'], host), EXIT.refused);
  assert.equal(JSON.parse(lines.at(-1)!).refusal, 'state_refused');
  assert.equal(readFileSync(sentinel, 'utf8'), '{"keep":true}');
});
