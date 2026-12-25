// Claim 7 (REQ-OBS-001, REQ-VERIFY-021) for a real verification, third group of observer states:
// invalid inbox records, compared with the run without an observer in this file's own world. The
// other groups are claim-7-verify-run.test.ts and claim-7-verify-run-2.test.ts; the run is in
// support/claim-7-verify-run.ts. The mark a command leaves for the observer is held to the same:
// with a session name, with a useless one and with a broken store the run stays the same.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createPrivateFolder, placesOf } from '../src/places.ts';
import { markCaller } from '../src/session-mark.ts';
import { liveRunsAreEqual } from './support/claim-7-verify-run.ts';
import { liveRun, resultFacts, VERIFIED_PROJECT } from './support/claim-7.ts';
import { makeWorld } from './support/world.ts';

test('claim 7: a real verify run with invalid inbox records equals the run without an observer, and its live result passes the observer unchanged', async (t) => {
  await liveRunsAreEqual(t, ['invalid-record']);
});

test('claim 7: the name of the calling session never changes a verify run', async (t) => {
  const world = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: VERIFIED_PROJECT });
  const session = '0a1b2c3d-0000-4000-8000-00000000000a';
  const named = { CLAUDE_CODE_SESSION_ID: session };
  const marksOf = (home: string) => {
    const { sessionMarks } = placesOf(home);
    if (!existsSync(sessionMarks)) return [];
    return readdirSync(sessionMarks).map((file) => readFileSync(join(sessionMarks, file), 'utf8'));
  };
  let reference;
  for (const [name, environment] of [
    ['absent', {}],
    ['healthy', named],
    ['broken-store', named],
  ] as const) {
    const home = join(world.root, `home-${name}`);
    mkdirSync(home);
    createPrivateFolder(join(home, '.temrax'), process.platform, process.env);
    const { sessionMarks } = placesOf(home);
    if (name === 'broken-store') {
      mkdirSync(dirname(sessionMarks), { recursive: true });
      writeFileSync(sessionMarks, 'A file in place of the folder');
    }
    const host = {
      ...world.host,
      home,
      environment: { ...world.host.environment, ...environment },
    };
    const live = await liveRun(world, host, world.repository, world.base);
    assert.equal(live.line.outcome, 'passed', name);
    const run = { line: live.line, facts: resultFacts(live.bytes) };
    reference ??= run;
    assert.deepEqual(run, reference, name);
  }
  assert.deepEqual(marksOf(join(world.root, 'home-absent')), []);
  const [mark, ...others] = marksOf(join(world.root, 'home-healthy'));
  assert.deepEqual(others, []);
  const { client, session: caller, worktree, head, at, project, ...rest } = JSON.parse(mark!);
  assert.deepEqual([client, head], ['claude-code', world.candidate]);
  const unnamed = { role: null, pullRequest: null };
  // The history of the folder shows that the commit was made there.
  assert.deepEqual(rest, { schemaVersion: 3, kind: 'session-mark', ...unnamed, made: true });
  // Neither the session's name nor a folder is readable in a mark.
  for (const digest of [caller, worktree, project.folder]) assert.match(digest, /^[0-9a-f]{64}$/u);
  assert.equal(project.name, null);
  assert.equal(new Date(at).toISOString(), at);

  // A name that is empty or malformed leaves no mark. A client that another one started inherits its
  // name, and nobody can tell which of the two called. Other commands leave none either.
  const call = ['verify', 'run', '--repository', world.repository];
  const home = join(world.root, 'home-absent');
  for (const [environment, argv] of [
    [{ CLAUDE_CODE_SESSION_ID: '' }, call],
    [{ CLAUDE_CODE_SESSION_ID: `../${session}\n` }, call],
    [{ ...named, CODEX_THREAD_ID: session }, call],
    [named, ['verify', 'plan', ...call.slice(2)]],
    [named, [...call.slice(0, 3), world.root]],
  ] as const)
    await markCaller({ ...world.host, home, environment }, argv);
  assert.deepEqual(marksOf(home), []);

  // Each command that shows work leaves one mark, and none of them fails with a broken store.
  const folder = ['--repository', world.repository];
  const commands = [['verify', 'run'], ['review', 'run'], ['qa'], ['deliver']];
  for (const [minute, command] of commands.entries()) {
    const now = () => new Date(Date.UTC(2030, 0, 2, 3, minute));
    const host = { ...world.host, environment: named, now };
    const healthy = join(world.root, 'home-healthy');
    await markCaller({ ...host, home: healthy }, [...command, ...folder]);
    assert.equal(marksOf(healthy).length, 2 + minute, command.join(' '));
    const broken = join(world.root, 'home-broken-store');
    await markCaller({ ...host, home: broken }, [...command, ...folder]);
    assert.equal(
      readFileSync(placesOf(broken).sessionMarks, 'utf8'),
      'A file in place of the folder',
    );
  }
});
