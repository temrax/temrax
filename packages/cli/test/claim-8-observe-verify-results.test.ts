// Claim 8 at the folder option of `temrax observe --verify-results`: a missing, a relative or a
// linked folder (and a file in place of a folder) is refused at the command line with its own
// code before anything is read or written, beside its valid twin, a real folder that is read.
// The file cases of the folder are in `observe.test.ts` and `telemetry/test/verify-result.test.ts`.
// Every name and value is invented; no network, no port.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { objectStoreFingerprint, observe } from '../src/observe.ts';
import { EXIT } from '../src/outcome.ts';
import { MAIN, observed, PATTERN } from './support/observed.ts';
import { gitPath, makeWorld, type World } from './support/world.ts';

const V2 = { schemaVersion: 2, observation: { predicate: 'merged-router-approval' } };

const last = (world: World) => JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;

test('claim 8 at `--verify-results`: a folder that is missing, relative or linked is refused, the real folder is read', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const fixture = readFileSync(
    new URL('../../telemetry/test/fixtures/verify-result-v1.json', import.meta.url),
    'utf8',
  );
  const results = join(world.root, 'verify-results');
  mkdirSync(join(results, 'merged'), { recursive: true });
  writeFileSync(
    join(results, 'merged', 'verify-result.json'),
    fixture.replace('1'.repeat(40), project.merged),
  );
  const argv = (...folders: string[]) => [
    'observe',
    '--repository',
    project.repository,
    '--main',
    MAIN,
    '--root',
    project.store,
    '--delivery-pattern',
    PATTERN,
    '--router-results',
    project.runs,
    ...folders.flatMap((folder) => ['--verify-results', folder]),
  ];
  // What a refused line must leave alone: the namespace below the external root and the results.
  const namespace = join(project.store, '.temrax');
  rmSync(namespace, { recursive: true, force: true });
  const resultsBefore = world.listing(results);

  // A link, a junction on Windows, to the real folder, and a link among the parents of one.
  const linked = join(world.root, 'results-link');
  symlinkSync(results, linked, 'junction');
  const file = join(world.root, 'results-file');
  writeFileSync(file, 'not a folder\n');
  const refused: [string, string[], string, number][] = [
    ['a missing folder', [join(world.root, 'missing')], 'source_missing', EXIT.refused],
    ['a relative folder', ['verify-results'], 'invalid_option', EXIT.refused],
    [
      'a relative folder with a parent step',
      [`..${sep}verify-results`],
      'invalid_option',
      EXIT.refused,
    ],
    ['a linked folder', [linked], 'source_refused', EXIT.refused],
    [
      'a linked folder with a trailing separator',
      [`${linked}${sep}`],
      'source_refused',
      EXIT.refused,
    ],
    ['a linked folder spelled with a dot', [`${linked}${sep}.`], 'source_refused', EXIT.refused],
    ['a folder below a link', [join(linked, 'merged')], 'source_refused', EXIT.refused],
    ['a file in place of the folder', [file], 'source_refused', EXIT.refused],
    // One bad folder among valid ones refuses the whole line.
    [
      'a valid folder and a missing one',
      [results, join(world.root, 'missing')],
      'source_missing',
      EXIT.refused,
    ],
    ['a valid folder and a linked one', [results, linked], 'source_refused', EXIT.refused],
  ];
  for (const [name, folders, code, exit] of refused) {
    assert.equal(await run(argv(...folders), world.host), exit, name);
    assert.equal(last(world).refusal, code, name);
    assert.equal(existsSync(namespace), false, `${name}: nothing is written`);
  }
  assert.deepEqual(world.listing(results), resultsBefore, 'the folder is untouched');

  // The valid twin: the real folder is read, the result of the merged head is one outcome.
  assert.equal(await run(argv(results), world.host), EXIT.passed);
  assert.equal(existsSync(namespace), true);
  const report = JSON.parse(readFileSync(last(world).reportJson as string, 'utf8'));
  assert.deepEqual(
    report.run.sources.find((source: { adapter: string }) => source.adapter === 'verify-result'),
    { adapter: 'verify-result', read: 1, refused: 0, lines: 0, outside: 0, outsideMembers: [] },
  );
  assert.deepEqual(world.listing(results), resultsBefore, 'the folder is only read');
});

test('V1.284 verify-result hints keep warm-vs-cold parity across topic fetches, same-size replacements, and nested evidence', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const fixture = readFileSync(
    new URL('../../telemetry/test/fixtures/verify-result-v1.json', import.meta.url),
    'utf8',
  );
  // Put results under the host's shared ~/.temrax/state/verify/results folder to exercise both
  // settled and foreign caching paths.
  const results = join(world.home, '.temrax', 'state', 'verify', 'results');
  const settledDir = join(results, 'settled');
  mkdirSync(settledDir, { recursive: true });
  const settledPath = join(settledDir, 'verify-result.json');
  const settledText = fixture.replace('1'.repeat(40), project.merged);
  writeFileSync(settledPath, settledText);

  const runGit = (cwd: string, args: readonly string[]) =>
    execFileSync(gitPath(), args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Toy',
        GIT_AUTHOR_EMAIL: 'toy@example.invalid',
        GIT_COMMITTER_NAME: 'Toy',
        GIT_COMMITTER_EMAIL: 'toy@example.invalid',
      },
    }).trim();

  // Create a commit in a separate clone so its SHA is initially foreign to project.repository.
  const otherRepo = join(world.root, 'other-repo');
  runGit(world.root, ['clone', '--quiet', project.repository, otherRepo]);
  writeFileSync(join(otherRepo, 'other.txt'), 'only in other\n');
  runGit(otherRepo, ['add', 'other.txt']);
  runGit(otherRepo, ['commit', '-m', 'foreign commit']);
  const foreignSha = runGit(otherRepo, ['rev-parse', 'HEAD']);
  const foreignDir = join(results, 'foreign');
  mkdirSync(foreignDir, { recursive: true });
  writeFileSync(
    join(foreignDir, 'verify-result.json'),
    fixture.replace('1'.repeat(40), foreignSha),
  );

  const baseArgv = (extra: string[] = []) => [
    'observe',
    '--repository',
    project.repository,
    '--main',
    MAIN,
    '--root',
    project.store,
    '--delivery-pattern',
    PATTERN,
    '--router-results',
    project.runs,
    ...extra,
  ];

  // 1. Cold run: reads settled (bound to merged) and filters foreignSha (not yet in project.repository).
  assert.equal(await run(baseArgv(), world.host), EXIT.passed);
  const hintFile = join(
    project.store,
    '.temrax',
    'observation',
    'operational',
    'verify-result-readings.json',
  );
  assert.equal(existsSync(hintFile), true, 'verify-result hint file is written');
  const coldReport = JSON.parse(readFileSync(last(world).reportJson as string, 'utf8'));
  const coldLine = last(world);

  // 2. Warm run: hits verify-result hints and produces the exact same read counts & known total.
  assert.equal(await run(baseArgv(), world.host), EXIT.passed);
  const warmReport = JSON.parse(readFileSync(last(world).reportJson as string, 'utf8'));
  assert.deepEqual(
    warmReport.run.sources.find((s: { adapter: string }) => s.adapter === 'verify-result'),
    coldReport.run.sources.find((s: { adapter: string }) => s.adapter === 'verify-result'),
  );
  assert.equal(
    (last(world).emitted as { known: number }).known,
    (coldLine.emitted as { written: number; known: number }).written +
      (coldLine.emitted as { known: number }).known,
  );

  // 3. Fetch foreignSha onto a topic ref WITHOUT moving main or decisions: warm run MUST detect it.
  runGit(project.repository, [
    'fetch',
    '--quiet',
    otherRepo,
    `${foreignSha}:refs/heads/fetched-topic`,
  ]);
  assert.equal(await run(baseArgv(), world.host), EXIT.passed);
  const afterFetchReport = JSON.parse(readFileSync(last(world).reportJson as string, 'utf8'));
  assert.equal(
    afterFetchReport.run.sources.find((s: { adapter: string }) => s.adapter === 'verify-result')
      ?.read,
    2,
    'previously foreign verify-result is read cold once its commit is fetched on a topic ref',
  );

  // 3b. Alternates fail-closed check: a second foreign commit becomes reachable ONLY via
  // .git/objects/info/alternates (no new packs or loose objects in project.repository).
  const altRepo = join(world.root, 'alt-repo');
  mkdirSync(altRepo, { recursive: true });
  runGit(altRepo, ['init', '--quiet', '-b', 'main']);
  writeFileSync(join(altRepo, 'alt.txt'), 'alt\n');
  runGit(altRepo, ['add', 'alt.txt']);
  runGit(altRepo, ['commit', '--quiet', '-m', 'alt commit']);
  const altSha = runGit(altRepo, ['rev-parse', 'HEAD']);
  const altDir = join(results, 'run-alt');
  mkdirSync(altDir, { recursive: true });
  writeFileSync(
    join(altDir, 'verify-result.json'),
    JSON.stringify({
      ...JSON.parse(fixture),
      run: 'd'.repeat(64),
      candidate: altSha,
      base: altSha,
      tree: runGit(altRepo, ['rev-parse', 'HEAD^{tree}']),
    }) + '\n',
  );
  // First warm pass caches run-alt as foreign.
  assert.equal(await run(baseArgv(), world.host), EXIT.passed);
  const beforeAlt = JSON.parse(readFileSync(last(world).reportJson as string, 'utf8'));
  assert.equal(
    beforeAlt.run.sources.find((s: { adapter: string }) => s.adapter === 'verify-result')?.read,
    2,
  );
  // Expose altRepo's objects via info/alternates: objectStoreFingerprint must fail closed.
  const alternatesFile = join(project.repository, '.git', 'objects', 'info', 'alternates');
  writeFileSync(alternatesFile, `${join(altRepo, '.git', 'objects').replaceAll('\\', '/')}\n`);
  assert.equal(await run(baseArgv(), world.host), EXIT.passed);
  const afterAlt = JSON.parse(readFileSync(last(world).reportJson as string, 'utf8'));
  assert.equal(
    afterAlt.run.sources.find((s: { adapter: string }) => s.adapter === 'verify-result')?.read,
    3,
    'info/alternates must disable the object-store skip and detect the newly visible foreign commit',
  );
  rmSync(alternatesFile, { force: true });
  rmSync(altDir, { recursive: true, force: true });

  // 3c. Unexpected entries in pack/, info/, or 00..ff/ must fail closed (null fingerprint).
  assert.notEqual(await objectStoreFingerprint(project.repository), null);
  const badPack = join(project.repository, '.git', 'objects', 'pack', 'unexpected.tmp');
  writeFileSync(badPack, 'x');
  assert.equal(await objectStoreFingerprint(project.repository), null);
  rmSync(badPack, { force: true });
  const badInfo = join(project.repository, '.git', 'objects', 'info', 'unexpected.txt');
  writeFileSync(badInfo, 'x');
  assert.equal(await objectStoreFingerprint(project.repository), null);
  rmSync(badInfo, { force: true });
  const badLooseDir = join(project.repository, '.git', 'objects', 'aa');
  mkdirSync(badLooseDir, { recursive: true });
  const badLoose = join(badLooseDir, 'not-a-hex-object');
  writeFileSync(badLoose, 'x');
  assert.equal(await objectStoreFingerprint(project.repository), null);
  rmSync(badLoose, { force: true });
  assert.notEqual(await objectStoreFingerprint(project.repository), null);

  // 3d. Failed batch + failed single known-commit read must never persist negative membership,
  // both for a newly seen candidate and for a previously cached foreign candidate being rechecked.
  const recoveryRepo = join(world.root, 'recovery-repo');
  mkdirSync(recoveryRepo, { recursive: true });
  runGit(recoveryRepo, ['init', '--quiet', '-b', 'main']);
  writeFileSync(join(recoveryRepo, 'rec.txt'), 'rec\n');
  runGit(recoveryRepo, ['add', 'rec.txt']);
  runGit(recoveryRepo, ['commit', '--quiet', '-m', 'recovery commit']);
  const recSha = runGit(recoveryRepo, ['rev-parse', 'HEAD']);
  writeFileSync(join(recoveryRepo, 'fresh.txt'), 'fresh\n');
  runGit(recoveryRepo, ['add', 'fresh.txt']);
  runGit(recoveryRepo, ['commit', '--quiet', '-m', 'fresh recovery commit']);
  const freshSha = runGit(recoveryRepo, ['rev-parse', 'HEAD']);
  const recDir = join(results, 'run-recovery');
  mkdirSync(recDir, { recursive: true });
  writeFileSync(
    join(recDir, 'verify-result.json'),
    JSON.stringify({
      ...JSON.parse(fixture),
      run: 'e'.repeat(64),
      candidate: recSha,
      base: recSha,
      tree: runGit(recoveryRepo, ['rev-parse', `${recSha}^{tree}`]),
    }) + '\n',
  );
  // First cache recSha while genuinely absent from project.repository.
  assert.equal(await run(baseArgv(), world.host), EXIT.passed);
  // Fetch both recSha (cached foreign) and freshSha (newly seen) onto topic refs, then run one
  // pass where batch + single commit checks fail.
  runGit(project.repository, [
    'fetch',
    '--quiet',
    recoveryRepo,
    `${freshSha}:refs/heads/recovery-topic`,
  ]);
  const freshDir = join(results, 'run-recovery-fresh');
  mkdirSync(freshDir, { recursive: true });
  writeFileSync(
    join(freshDir, 'verify-result.json'),
    JSON.stringify({
      ...JSON.parse(fixture),
      run: 'f'.repeat(64),
      candidate: freshSha,
      base: recSha,
      tree: runGit(recoveryRepo, ['rev-parse', `${freshSha}^{tree}`]),
    }) + '\n',
  );
  const failAll = async (_repo: string, ids: readonly string[]) => ({
    known: new Set<string>(),
    unchecked: new Set(ids),
  });
  assert.equal(
    await observe(baseArgv().slice(1), world.host, { checkCommits: failAll }),
    EXIT.passed,
  );
  const afterFailedRecheck = JSON.parse(readFileSync(last(world).reportJson as string, 'utf8'));
  assert.equal(
    afterFailedRecheck.run.sources.find((s: { adapter: string }) => s.adapter === 'verify-result')
      ?.read,
    1,
  );
  // With ZERO object or ref changes, the next healthy pass MUST detect and read both recSha & freshSha.
  assert.equal(await run(baseArgv(), world.host), EXIT.passed);
  const afterRecovery = JSON.parse(readFileSync(last(world).reportJson as string, 'utf8'));
  assert.equal(
    afterRecovery.run.sources.find((s: { adapter: string }) => s.adapter === 'verify-result')?.read,
    4,
    'present topic candidates (fresh and cached-foreign) must not remain skipped after a failed batch+single check with no object or ref change',
  );
  rmSync(recDir, { recursive: true, force: true });
  rmSync(freshDir, { recursive: true, force: true });

  // 4. Same-size replacement of settled verify-result.json retaining original mtime: ctimeNs
  // change must force a cold re-read and surface the conflicting event for the same eventId.
  const beforeStat = lstatSync(settledPath);
  const changedSameSize = settledText.replace('10:00:00Z', '10:00:01Z');
  assert.equal(Buffer.byteLength(changedSameSize, 'utf8'), Buffer.byteLength(settledText, 'utf8'));
  writeFileSync(settledPath, changedSameSize);
  utimesSync(settledPath, beforeStat.atime, beforeStat.mtime);
  assert.equal(await run(baseArgv(), world.host), EXIT.passed);
  const afterTamperReport = JSON.parse(readFileSync(last(world).reportJson as string, 'utf8'));
  assert.ok(
    afterTamperReport.run.olderReadingKept > 0 ||
      afterTamperReport.gaps.some((g: { id: string }) => g.id === 'conflicting_event_ids'),
    `same-size mtime-preserving replacement must invalidate hint and be read cold (run=${JSON.stringify(afterTamperReport.run)}, gaps=${JSON.stringify(afterTamperReport.gaps)})`,
  );
  // Restore valid settled file for nested evidence test.
  writeFileSync(settledPath, settledText);
  assert.equal(await run(baseArgv(), world.host), EXIT.passed);

  // 5. Nested-evidence test: with --verify-evidence pointing to the same root, adding a nested
  // proof under an existing shard leaves the top-level root unchanged; verify-result skipping is
  // disabled when --verify-evidence is supplied so the nested proof is always read fresh.
  const evidenceRoot = join(world.root, 'verify-evidence');
  const rawRun = 'a'.repeat(32);
  const runHash = createHash('sha256').update(rawRun).digest('hex');
  const stepFixture = JSON.stringify({
    ...JSON.parse(fixture),
    run: runHash,
    candidate: project.merged,
    base: runGit(project.repository, ['rev-parse', `${project.merged}^`]),
    tree: runGit(project.repository, ['rev-parse', `${project.merged}^{tree}`]),
  });
  writeFileSync(settledPath, stepFixture + '\n');
  const proofBytes = Buffer.from('{}\n', 'utf8');
  const proofDigest = createHash('sha256').update(proofBytes).digest('hex');
  const storeDir = join(evidenceRoot, 'journal', 'b'.repeat(32), rawRun);
  const shardDir = join(evidenceRoot, 'evidence', proofDigest.slice(0, 2));
  mkdirSync(storeDir, { recursive: true });
  mkdirSync(shardDir, { recursive: true });
  // Run once with --verify-evidence while the nested green pointer & shard proof are still absent.
  assert.equal(await run(baseArgv(['--verify-evidence', evidenceRoot]), world.host), EXIT.passed);
  const beforeNested = JSON.parse(readFileSync(last(world).reportJson as string, 'utf8'));
  const beforeSteps = beforeNested.run.sources.find(
    (s: { adapter: string }) => s.adapter === 'verify-step',
  );
  assert.equal(beforeSteps?.read, 0);
  // Drop a nested green pointer + shard proof inside existing folders (grandparent mtime unchanged!).
  writeFileSync(join(storeDir, 'green'), `{"green":"${proofDigest}"}\n`);
  writeFileSync(join(shardDir, proofDigest), proofBytes);
  assert.equal(await run(baseArgv(['--verify-evidence', evidenceRoot]), world.host), EXIT.passed);
  const afterNested = JSON.parse(readFileSync(last(world).reportJson as string, 'utf8'));
  const afterSteps = afterNested.run.sources.find(
    (s: { adapter: string }) => s.adapter === 'verify-step',
  );
  assert.equal(
    afterSteps?.read,
    1,
    `nested proof added inside existing shard must be read cold when --verify-evidence is set (before=${JSON.stringify(beforeSteps)}, after=${JSON.stringify(afterSteps)})`,
  );
});
