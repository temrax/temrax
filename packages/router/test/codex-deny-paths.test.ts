// Every deny rule the Codex CLI receives names a path that exists when its attempt starts. A rule
// on a missing path is left out and reported with the attempt, and the job hands the report on; a
// path the host cannot inspect keeps its rule. No client starts: the launcher answers from a queue.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  codexArgs,
  codexConfig,
  codexNonStrictConfig,
  ProviderRegistry,
  runJob,
} from '../src/index.ts';
import type { AttemptRequest, CodexConfinement } from '../src/index.ts';
import { denyPathMissing } from '../src/providers/codex-cli.ts';
import {
  codexStream,
  EXECUTABLE,
  fixtureCodexProvider,
  launcher,
  openaiPrimary,
  ran,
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
  answers = [LOGGED_IN(), ran(codexStream('success'))],
  confinement?: CodexConfinement,
) {
  const h = launcher(answers);
  const adapter = fixtureCodexProvider({
    executable: EXECUTABLE,
    environment: {},
    launch: h.launch,
    modelEvidence: async () => ({ model: MODEL, effort: EFFORT }),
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
  // Every other answer keeps the rule: here the file system refuses to look the name up at all.
  const refused = join(p.root, `a${String.fromCharCode(0)}b`);
  assert.equal(await denyPathMissing(refused, 'native'), false);
});

test('a path the host and the client do not read alike keeps its rule, without a look-up', async (t) => {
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

test('strict: a deny path missing as the attempt starts is left out and reported; one that exists is kept', async (t) => {
  const p = places(t);
  const left = attempt([p.folder, p.leaf, p.file, p.branch]);
  const reported = await left.report;
  assert.equal(reported.outcome, 'completed');
  assert.deepEqual(reported.denyLeftOut, [p.leaf, p.branch]);
  assert.deepEqual(left.commands[1]!.args, strictArgs([p.folder, p.file]));
  // The twin: every path exists, every rule reaches the client and nothing is reported.
  const kept = attempt([p.folder, p.file]);
  const whole = await kept.report;
  assert.equal(whole.outcome, 'completed');
  assert.equal('denyLeftOut' in whole, false);
  assert.deepEqual(kept.commands[1]!.args, strictArgs([p.folder, p.file]));
});

test('strict: a rule left out is reported on every ending of the attempt, also without inference', async (t) => {
  const p = places(t);
  const refused = attempt([p.leaf], [ran('', { code: 1 })]);
  const reported = await refused.report;
  assert.equal(reported.outcome, 'authentication_failed');
  assert.deepEqual(reported.denyLeftOut, [p.leaf]);
  assert.equal(refused.commands.length, 1);
  const failed = attempt([p.leaf], [LOGGED_IN(), ran(codexStream('failed'))]);
  assert.deepEqual((await failed.report).denyLeftOut, [p.leaf]);
});

test('non-strict: a credential file missing as the attempt starts is left out and reported; one that exists is kept', async (t) => {
  const p = places(t);
  const credentials = [p.file, p.leaf];
  // The strict deny list is not the one in use: a missing path in it is neither looked up nor
  // reported.
  const left = attempt([p.branch], undefined, { kind: 'non-strict', credentials });
  const reported = await left.report;
  assert.equal(reported.outcome, 'completed');
  assert.deepEqual(reported.denyLeftOut, [p.leaf]);
  assert.deepEqual(
    left.commands[1]!.args,
    codexArgs(WORKDIR, MODEL, EFFORT, codexNonStrictConfig([p.file])),
  );
  const kept = attempt([p.branch], undefined, { kind: 'non-strict', credentials: [p.file] });
  assert.equal('denyLeftOut' in (await kept.report), false);
});

// A review job on the subscription with the Codex adapter only, under the given host deny paths.
async function codexJob(hostDeny: readonly string[]) {
  const h = launcher([LOGGED_IN(), ran(codexStream('success'))]);
  const adapter = fixtureCodexProvider({
    executable: EXECUTABLE,
    environment: {},
    launch: h.launch,
    modelEvidence: async () => ({ model: MODEL, effort: EFFORT }),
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
  const permissions = h.commands[1]?.args.find((arg) =>
    arg.startsWith('permissions.temrax_review='),
  );
  return { answer, probed, permissions: permissions ?? '' };
}

test('a job hands on the deny rules its attempts left out; its twin with every path present has none', async (t) => {
  const p = places(t);
  const rule = (path: string) => `${JSON.stringify(path)}="deny"`;
  const left = await codexJob([p.folder, p.leaf]);
  assert.equal(left.answer.result.status, 'finished');
  assert.deepEqual(left.answer.denyLeftOut, [
    { channel: 'codex-cli', billing: 'subscription', paths: [p.leaf] },
  ]);
  assert.ok(left.permissions.includes(rule(p.folder)));
  assert.ok(!left.permissions.includes(JSON.stringify(p.leaf)));
  // The probe gate is handed the whole read profile: a probe creates what it denies.
  assert.deepEqual(left.probed, [[p.folder, p.leaf]]);
  const whole = await codexJob([p.folder]);
  assert.equal(whole.answer.result.status, 'finished');
  assert.equal('denyLeftOut' in whole.answer, false);
  assert.ok(whole.permissions.includes(rule(p.folder)));
});
