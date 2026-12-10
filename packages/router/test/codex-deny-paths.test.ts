// Every deny rule the Codex CLI receives names a path that exists when its attempt starts: an
// attempt with a missing deny path is refused before the client starts, its twin with every path
// present runs. A path the host cannot inspect keeps its rule, and the look-ups run under the
// attempt's abort and deadline. No client starts: the launcher answers from a queue.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  codexArgs,
  codexConfig,
  codexNonStrictConfig,
  DENY_PATH_MISSING,
  denyEntryMissing,
  denyPathMissing,
  ProviderRegistry,
  runJob,
} from '../src/index.ts';
import type { AttemptRequest, CodexConfinement } from '../src/index.ts';
import { PathResolutionStopped } from '../src/launchers/index.ts';
import { underControls } from '../src/providers/codex-cli.ts';
import {
  codexStream,
  EXECUTABLE,
  fixtureCodexProvider,
  launcher,
  openaiPrimary,
  ran,
  readLast,
  WORKDIR,
} from './support/fixtures.ts';
import { context, job } from './support/jobs.ts';
import { checkoutRoot, releaseFor } from './support/view.ts';

const MODEL = openaiPrimary.model;
const EFFORT = openaiPrimary.effort;
const LOGGED_IN = () => ran('Logged in using ChatGPT');

// A folder of the test's own with a folder and a file that exist, and paths that do not.
function places(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'temrax-codex-deny-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'present');
  mkdirSync(folder);
  const file = join(root, 'file.txt');
  writeFileSync(file, 'invented\n');
  return { root, folder, file, leaf: join(root, 'b'), branch: join(root, 'gone', 'b') };
}

// One attempt of the Codex adapter under the given confinement, with `deny` as the strict
// profile's deny list.
function attempt(
  deny: readonly string[],
  confinement?: CodexConfinement,
  controls: Pick<AttemptRequest, 'signal' | 'deadline'> = {},
) {
  const h = launcher([LOGGED_IN(), ran(codexStream('success'))]);
  const adapter = fixtureCodexProvider({
    executable: EXECUTABLE,
    environment: {},
    launch: h.launch,
    modelEvidence: async () => ({ model: MODEL, effort: EFFORT, commands: readLast(h.commands) }),
    ...(confinement === undefined ? {} : { confinement }),
  });
  const release = releaseFor(WORKDIR);
  const request: AttemptRequest = {
    operation: 'review',
    model: MODEL,
    effort: EFFORT,
    prompt: 'Review the change.',
    credential: null,
    release: {
      ...release,
      profiles: { ...release.profiles, codex: { ...release.profiles.codex!, deny } },
    },
    ...controls,
  };
  return { commands: h.commands, report: adapter.attempt(request) };
}

const strictArgs = (deny: readonly string[]) =>
  codexArgs(
    WORKDIR,
    MODEL,
    EFFORT,
    codexConfig({ deny, denyNames: releaseFor(WORKDIR).profiles.codex!.denyNames }),
  );

test('a deny path is missing only when the host answers that no such file or folder exists', async (t) => {
  const p = places(t);
  assert.equal(await denyPathMissing(p.folder, 'native'), false);
  assert.equal(await denyPathMissing(p.file, 'native'), false);
  assert.equal(await denyPathMissing(p.leaf, 'native'), true);
  assert.equal(await denyPathMissing(p.branch, 'native'), true);
  // Below a file there is no such folder either (ENOTDIR on POSIX, ENOENT on Windows).
  assert.equal(await denyPathMissing(join(p.file, 'b'), 'native'), true);
  // Every other answer is not "missing": here the file system refuses to look the name up at all.
  const refused = join(p.root, `a${String.fromCharCode(0)}b`);
  assert.equal(await denyPathMissing(refused, 'native'), false);
});

// A link at `link` to `target`: a file link where the host allows one, else a junction (a
// Windows host without the right to make file links).
function dangling(link: string, target: string): void {
  try {
    symlinkSync(target, link, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    symlinkSync(target, link, 'junction');
  }
}

test('a link counts as present for its own entry, and as missing when its target is', async (t) => {
  const p = places(t);
  const link = join(p.root, 'keys.env');
  dangling(link, join(p.root, 'gone', 'keys.env'));
  // The entry look-up does not follow the link; the adapter's look-up does.
  assert.equal(await denyEntryMissing(link, 'native'), false);
  assert.equal(await denyPathMissing(link, 'native'), true);
  // Its twins: a path with no entry is missing for both, an existing file for neither.
  assert.equal(await denyEntryMissing(p.leaf, 'native'), true);
  assert.equal(await denyPathMissing(p.leaf, 'native'), true);
  assert.equal(await denyEntryMissing(p.file, 'native'), false);
  assert.equal(await denyEntryMissing(join(p.file, 'b'), 'native'), true);
  // The same host-form rule: a path the host cannot read as the client does is never missing.
  assert.equal(await denyEntryMissing('/temrax-invented/b', 'native', 'win32'), false);
  assert.equal(await denyEntryMissing('/temrax-invented/b', 'wsl', 'linux'), false);
});

test('a path the host and the client do not read alike is never missing, without a look-up', async (t) => {
  // None of these can exist on the host, so a look-up would answer "missing".
  assert.equal(await denyPathMissing('/temrax-invented/b', 'native', 'win32'), false);
  assert.equal(await denyPathMissing('C:\\temrax-invented\\b', 'native', 'linux'), false);
  assert.equal(await denyPathMissing('/srv/example/b', 'wsl', 'win32'), false);
  assert.equal(await denyPathMissing('\\\\example\\share\\b', 'wsl', 'win32'), false);
  assert.equal(await denyPathMissing('/temrax-invented/b', 'wsl', 'linux'), false);
  // The twin: a host-form path of this host is looked up, for the WSL launcher a drive path.
  const p = places(t);
  assert.equal(await denyPathMissing(p.leaf, 'native'), true);
  if (process.platform === 'win32') assert.equal(await denyPathMissing(p.leaf, 'wsl'), true);
});

test('strict: an attempt with a missing deny path is refused before the client starts; its twin runs with every rule', async (t) => {
  const p = places(t);
  for (const missing of [p.leaf, p.branch, join(p.file, 'b')]) {
    const refused = attempt([p.folder, missing, p.file]);
    const reported = await refused.report;
    assert.equal(reported.outcome, 'invalid_response');
    assert.equal(reported.detail, DENY_PATH_MISSING);
    assert.equal(refused.commands.length, 0, 'not even the login check starts');
  }
  const twin = attempt([p.folder, p.file]);
  assert.equal((await twin.report).outcome, 'completed');
  assert.deepEqual(twin.commands[1]!.args, strictArgs([p.folder, p.file]));
});

test('non-strict: a missing credential file refuses the attempt; the strict deny list is not the one in use', async (t) => {
  const p = places(t);
  const refused = attempt([], { kind: 'non-strict', credentials: [p.file, p.leaf] });
  const reported = await refused.report;
  assert.equal(reported.detail, DENY_PATH_MISSING);
  assert.equal(refused.commands.length, 0);
  // A missing path of the strict list neither refuses nor reaches the client.
  const twin = attempt([p.branch], { kind: 'non-strict', credentials: [p.file] });
  assert.equal((await twin.report).outcome, 'completed');
  assert.deepEqual(
    twin.commands[1]!.args,
    codexArgs(WORKDIR, MODEL, EFFORT, codexNonStrictConfig([p.file])),
  );
});

test('existence is judged as each attempt starts', async (t) => {
  const p = places(t);
  assert.equal((await attempt([p.leaf]).report).detail, DENY_PATH_MISSING);
  mkdirSync(p.leaf);
  assert.equal((await attempt([p.leaf]).report).outcome, 'completed');
});

test('the look-ups run under the attempt controls: an aborted or late attempt starts none and waits for none', async (t) => {
  const p = places(t);
  // Stopped before the look-ups: interrupted or late, nothing launched.
  const abort = new AbortController();
  abort.abort();
  const aborted = attempt([p.leaf], undefined, { signal: abort.signal });
  assert.equal((await aborted.report).outcome, 'interrupted');
  assert.equal(aborted.commands.length, 0);
  const late = attempt([p.leaf], undefined, { deadline: Date.now() - 1 });
  assert.equal((await late.report).outcome, 'limit_exceeded');
  assert.equal(late.commands.length, 0);
  // A look-up that never answers is given up at the deadline and on an abort.
  const never = () => new Promise<boolean>(() => undefined);
  let started = 0;
  const counted = () => {
    started += 1;
    return never();
  };
  const begun = Date.now();
  await assert.rejects(
    underControls({ deadline: Date.now() + 50 }, counted),
    (error: unknown) => error instanceof PathResolutionStopped && error.reason === 'deadline',
  );
  assert.ok(Date.now() - begun < 5_000);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 20);
  await assert.rejects(
    underControls({ signal: stop.signal }, counted),
    (error: unknown) => error instanceof PathResolutionStopped && error.reason === 'aborted',
  );
  // A stopped attempt starts no look-up at all; a live one returns the look-up's answer.
  await assert.rejects(underControls({ signal: abort.signal }, counted), PathResolutionStopped);
  assert.equal(started, 2);
  assert.equal(await underControls({ deadline: Date.now() + 60_000 }, async () => 7), 7);
});

// A review job on the subscription with the Codex adapter only, under the given host deny paths.
async function codexJob(hostDeny: readonly string[]) {
  const h = launcher([LOGGED_IN(), ran(codexStream('success'))]);
  const adapter = fixtureCodexProvider({
    executable: EXECUTABLE,
    environment: {},
    launch: h.launch,
    modelEvidence: async () => ({ model: MODEL, effort: EFFORT, commands: readLast(h.commands) }),
  });
  const probed: (readonly string[])[] = [];
  const answer = await runJob(
    job({ operation: 'review', configuredRoute: 'subscription-only' }),
    context(new ProviderRegistry([adapter]), {
      cli: {
        checkoutRoot: checkoutRoot(),
        probe: async ({ profiles }) => {
          probed.push(profiles.codex!.deny);
          return true;
        },
        hostDeny,
      },
    }),
  );
  return { answer, probed, commands: h.commands };
}

test('a job whose deny path is missing starts no client and ends blocked; its twin with every path present finishes', async (t) => {
  const p = places(t);
  const refused = await codexJob([p.folder, p.leaf]);
  assert.equal(refused.answer.result.status, 'blocked');
  assert.equal(refused.commands.length, 0);
  // The probe gate is handed the whole read profile.
  assert.deepEqual(refused.probed, [[p.folder, p.leaf]]);
  const twin = await codexJob([p.folder, p.file]);
  assert.equal(twin.answer.result.status, 'finished');
  const permissions = twin.commands[1]!.args.find((arg) =>
    arg.startsWith('permissions.temrax_review='),
  )!;
  for (const path of [p.folder, p.file])
    assert.ok(permissions.includes(`${JSON.stringify(path)}="deny"`), path);
});
