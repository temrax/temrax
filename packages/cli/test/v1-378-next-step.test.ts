import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deliveryLines, deliverySteps } from '../src/agents/text.ts';
import type { Applied } from '../src/agents/text.ts';
import { run } from '../src/cli.ts';
import { NETWORK_WAIT_NOTICE_MS } from '../src/network-wait.ts';
import { diagnoseMissingOrigin, missingOriginNextStep } from '../src/origin-default.ts';
import { EXIT } from '../src/outcome.ts';
import { makeHost, makeWorld, gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const CONFIG_JSON = `${JSON.stringify(
  {
    schemaVersion: 10,
    operation: { mode: 'single-user' },
  },
  null,
  2,
)}\n`;

const PACKAGE_JSON = `${JSON.stringify({ name: 'demo', scripts: { test: 'node --test "test/*.test.mjs"' } }, null, 2)}\n`;
const TEST_FILE = "import test from 'node:test';\ntest('ok', () => {});\n";

function writeProjectFiles(repo: string, includeConfig: boolean) {
  mkdirSync(join(repo, 'test'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), PACKAGE_JSON);
  writeFileSync(join(repo, 'test', 'a.test.mjs'), TEST_FILE);
  writeFileSync(join(repo, '.gitignore'), '');
  if (includeConfig) writeFileSync(join(repo, 'temrax.config.json'), CONFIG_JSON);
}

function git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync(gitPath(), [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      ...env,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

async function inDir<T>(folder: string, action: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  try {
    process.chdir(folder);
    return await action();
  } finally {
    process.chdir(before);
  }
}

function makeTempWorkspace(t: test.TestContext) {
  const base = makeHost(t, null);
  const { root, home } = base;
  const runCmd = async (cwd: string, argv: readonly string[]) => {
    const lineStart = base.lines.length;
    const errStart = base.output.stderr.length;
    const exit = await inDir(cwd, () => run([...argv], base.host));
    return {
      exit,
      stdout: base.lines.slice(lineStart).join('\n'),
      stderr: base.output.stderr.slice(errStart),
    };
  };
  return { root, home, host: base.host, output: base.output, lines: base.lines, runCmd };
}

function makePopulatedBare(root: string, name: string, branch = 'main'): string {
  const bare = join(root, `${name}.git`);
  const seed = join(root, `${name}-seed`);
  mkdirSync(bare, { recursive: true });
  mkdirSync(seed, { recursive: true });
  git(bare, ['init', '--bare', '-b', branch]);
  git(seed, ['init', '-b', branch]);
  writeProjectFiles(seed, true);
  git(seed, ['add', '.']);
  git(seed, ['commit', '-m', 'Initial commit']);
  git(seed, ['remote', 'add', 'origin', bare]);
  git(seed, ['push', '-u', 'origin', branch]);
  return bare;
}

test('V1.378 place 1: empty repo (0 commits) names first commit (+ temrax init only when config is missing), never bare set-head, and works once followed', async (t) => {
  const w = makeTempWorkspace(t);
  const repo = join(w.root, 'empty-repo');
  const bare = join(w.root, 'empty-origin.git');
  mkdirSync(repo, { recursive: true });
  mkdirSync(bare, { recursive: true });
  git(bare, ['init', '--bare', '-b', 'main']);
  git(repo, ['init', '-b', 'main']);

  // Completely empty `git init -b main` (0 files, 0 commits, no temrax.config.json)
  const ui1 = await w.runCmd(repo, ['ui', '--no-open']);
  const obs1 = await w.runCmd(repo, ['observe']);
  const ag1 = await w.runCmd(repo, ['agents', '--json']);
  const ver1 = await w.runCmd(repo, ['verify', 'plan']);

  assert.equal(ui1.exit, EXIT.passed);
  assert.equal(JSON.parse(ui1.stdout).journal, 'not_set_up');
  assert.equal(JSON.parse(ui1.stdout).code, 'repository_unreadable');
  assert.match(
    ui1.stderr,
    /no commits yet.*Add your project files.*git status.*make the first commit/iu,
  );
  assert.doesNotMatch(ui1.stderr, /git add \./u);
  assert.match(ui1.stderr, /temrax init/u);

  assert.equal(obs1.exit, EXIT.refused);
  assert.equal(JSON.parse(obs1.stdout).refusal, 'repository_unreadable');
  assert.match(
    JSON.parse(obs1.stdout).message,
    /no commits yet.*Add your project files.*temrax init/iu,
  );
  assert.doesNotMatch(JSON.parse(obs1.stdout).message, /git add \./u);

  assert.equal(ag1.exit, EXIT.passed);
  const ag1Json = JSON.parse(ag1.stdout);
  assert.equal(ag1Json.inEffect.code, 'repository_unreadable');
  assert.match(ag1Json.inEffect.cause, /no commits yet/iu);
  assert.match(ag1Json.inEffect.next, /Add your project files.*git status.*temrax init/iu);

  assert.equal(ver1.exit, EXIT.refused);
  assert.equal(JSON.parse(ver1.stdout).refusal, 'base_unresolved');
  assert.match(
    JSON.parse(ver1.stdout).message,
    /origin\/HEAD.*no commits yet.*Add your project files.*temrax init.*--repository.*--base/iu,
  );

  // Follow step 1: add project files (with temrax.config.json), still 0 commits -> should NOT ask for temrax init
  writeProjectFiles(repo, true);
  const obs2 = await w.runCmd(repo, ['observe']);
  const ag2 = await w.runCmd(repo, ['agents', '--json']);
  const ver2 = await w.runCmd(repo, ['verify', 'plan']);
  assert.match(JSON.parse(obs2.stdout).message, /no commits yet/iu);
  assert.doesNotMatch(JSON.parse(obs2.stdout).message, /temrax init/u);
  assert.doesNotMatch(JSON.parse(ag2.stdout).inEffect.next, /temrax init/u);
  assert.doesNotMatch(JSON.parse(ver2.stdout).message, /temrax init/u);

  // Follow the printed steps literally: commit, add origin, push, set-head --auto
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'Initial commit']);
  git(repo, ['remote', 'add', 'origin', bare]);
  git(repo, ['push', '-u', 'origin', 'main']);
  git(repo, ['remote', 'set-head', 'origin', '--auto']);

  const uiOk = await w.runCmd(repo, ['ui', '--no-open']);
  const obsOk = await w.runCmd(repo, ['observe']);
  const agOk = await w.runCmd(repo, ['agents', '--json']);
  git(repo, ['switch', '-c', 'change']);
  writeFileSync(join(repo, 'note.txt'), 'change\n');
  git(repo, ['add', 'note.txt']);
  git(repo, ['commit', '-m', 'Change']);
  const verOk = await w.runCmd(repo, ['verify', 'plan']);
  assert.equal(JSON.parse(uiOk.stdout).journal, 'collected');
  assert.equal(obsOk.exit, EXIT.passed, obsOk.stdout);
  assert.equal(JSON.parse(agOk.stdout).inEffect.state, 'read');
  assert.equal(verOk.exit, EXIT.passed, verOk.stdout);
});

test('V1.378 place 2: commits without origin advises git remote add origin + push + set-head, and works once followed', async (t) => {
  const w = makeTempWorkspace(t);
  const repo = join(w.root, 'no-origin');
  const bare = join(w.root, 'no-origin-dest.git');
  mkdirSync(repo, { recursive: true });
  mkdirSync(bare, { recursive: true });
  git(bare, ['init', '--bare', '-b', 'main']);
  git(repo, ['init', '-b', 'main']);
  writeProjectFiles(repo, true);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'Initial commit']);

  const ui = await w.runCmd(repo, ['ui', '--no-open']);
  const obs = await w.runCmd(repo, ['observe']);
  const ag = await w.runCmd(repo, ['agents', '--json']);
  const ver = await w.runCmd(repo, ['verify', 'plan']);

  assert.equal(JSON.parse(ui.stdout).journal, 'not_set_up');
  assert.match(
    ui.stderr,
    /no "origin" remote.*git remote add origin <repository-url>.*git push -u origin main/iu,
  );

  assert.equal(obs.exit, EXIT.refused);
  assert.equal(JSON.parse(obs.stdout).refusal, 'repository_unreadable');
  assert.match(
    JSON.parse(obs.stdout).message,
    /no "origin" remote.*git remote add origin <repository-url>.*git push -u origin main/iu,
  );

  const agJson = JSON.parse(ag.stdout);
  assert.equal(agJson.inEffect.code, 'repository_unreadable');
  assert.match(agJson.inEffect.cause, /no "origin" remote/iu);
  assert.match(
    agJson.inEffect.next,
    /git remote add origin <repository-url>.*git push -u origin main/iu,
  );

  assert.equal(ver.exit, EXIT.refused);
  assert.equal(JSON.parse(ver.stdout).refusal, 'base_unresolved');
  assert.match(
    JSON.parse(ver.stdout).message,
    /origin\/HEAD.*no "origin" remote.*git remote add origin <repository-url>.*git push -u origin main.*--repository.*--base/iu,
  );

  // Also test `agents set` on detached HEAD without origin (`agents/text.ts:393` wait path)
  git(repo, ['checkout', '--detach', 'HEAD']);
  const setDetached = await w.runCmd(repo, ['agents', 'set', '--merge', 'owner']);
  assert.equal(setDetached.exit, EXIT.passed, setDetached.stdout);
  assert.match(setDetached.stdout, /no "origin" remote.*git remote add origin <repository-url>/iu);
  assert.doesNotMatch(setDetached.stdout, /git fetch origin/u);
  git(repo, ['checkout', '--', 'temrax.config.json']);
  git(repo, ['switch', 'main']);

  // Follow the printed steps literally
  git(repo, ['remote', 'add', 'origin', bare]);
  git(repo, ['push', '-u', 'origin', 'main']);
  git(repo, ['remote', 'set-head', 'origin', '--auto']);

  const uiOk = await w.runCmd(repo, ['ui', '--no-open']);
  const obsOk = await w.runCmd(repo, ['observe']);
  const agOk = await w.runCmd(repo, ['agents', '--json']);
  git(repo, ['switch', '-c', 'change']);
  writeFileSync(join(repo, 'note.txt'), 'change\n');
  git(repo, ['add', 'note.txt']);
  git(repo, ['commit', '-m', 'Change']);
  const verOk = await w.runCmd(repo, ['verify', 'plan']);
  assert.equal(JSON.parse(uiOk.stdout).journal, 'collected');
  assert.equal(obsOk.exit, EXIT.passed, obsOk.stdout);
  assert.equal(JSON.parse(agOk.stdout).inEffect.state, 'read');
  assert.equal(verOk.exit, EXIT.passed, verOk.stdout);
});

test('V1.378 place 3: origin configured and never fetched advises git fetch origin first, and works once followed', async (t) => {
  const w = makeTempWorkspace(t);
  const bare = makePopulatedBare(w.root, 'populated');
  const repo = join(w.root, 'unfetched');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  writeProjectFiles(repo, true);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'Local commit']);
  git(repo, ['remote', 'add', 'origin', bare]);

  const ui = await w.runCmd(repo, ['ui', '--no-open']);
  const obs = await w.runCmd(repo, ['observe']);
  const ag = await w.runCmd(repo, ['agents', '--json']);
  const ver = await w.runCmd(repo, ['verify', 'plan']);

  assert.match(ui.stderr, /git fetch origin/u);
  assert.equal(obs.exit, EXIT.refused);
  assert.match(JSON.parse(obs.stdout).message, /git fetch origin/u);
  assert.match(JSON.parse(ag.stdout).inEffect.next, /git fetch origin/u);
  assert.equal(ver.exit, EXIT.refused);
  assert.match(
    JSON.parse(ver.stdout).message,
    /origin\/HEAD.*git fetch origin.*--repository.*--base/u,
  );

  // Follow the printed command literally
  git(repo, ['fetch', 'origin']);
  git(repo, ['remote', 'set-head', 'origin', '--auto']);

  const uiOk = await w.runCmd(repo, ['ui', '--no-open']);
  const obsOk = await w.runCmd(repo, ['observe']);
  const agOk = await w.runCmd(repo, ['agents', '--json']);
  git(repo, ['switch', '-c', 'change', 'origin/main']);
  writeFileSync(join(repo, 'note.txt'), 'change\n');
  git(repo, ['add', 'note.txt']);
  git(repo, ['commit', '-m', 'Change']);
  const verOk = await w.runCmd(repo, ['verify', 'plan']);
  assert.equal(JSON.parse(uiOk.stdout).journal, 'collected');
  assert.equal(obsOk.exit, EXIT.passed, obsOk.stdout);
  assert.equal(JSON.parse(agOk.stdout).inEffect.state, 'read');
  assert.equal(verOk.exit, EXIT.passed, verOk.stdout);
});

test('V1.378 place 4: origin fetched without origin/HEAD advises git remote set-head origin --auto, and works once followed', async (t) => {
  const w = makeTempWorkspace(t);
  const bare = makePopulatedBare(w.root, 'trunk-remote', 'trunk');
  const repo = join(w.root, 'no-head');
  git(w.root, ['clone', bare, repo]);
  git(repo, ['symbolic-ref', '-d', 'refs/remotes/origin/HEAD']);

  const ui = await w.runCmd(repo, ['ui', '--no-open']);
  const obs = await w.runCmd(repo, ['observe']);
  const ag = await w.runCmd(repo, ['agents', '--json']);
  const ver = await w.runCmd(repo, ['verify', 'plan']);

  assert.match(ui.stderr, /git remote set-head origin --auto/u);
  assert.equal(obs.exit, EXIT.refused);
  assert.match(JSON.parse(obs.stdout).message, /git remote set-head origin --auto/u);
  assert.match(JSON.parse(ag.stdout).inEffect.next, /git remote set-head origin --auto/u);
  assert.doesNotMatch(JSON.parse(ag.stdout).inEffect.next, /git fetch origin/u);
  assert.equal(ver.exit, EXIT.refused);
  assert.match(
    JSON.parse(ver.stdout).message,
    /origin\/HEAD.*git remote set-head origin --auto.*--repository.*--base/u,
  );

  // Follow the printed command literally
  git(repo, ['remote', 'set-head', 'origin', '--auto']);

  const uiOk = await w.runCmd(repo, ['ui', '--no-open']);
  const obsOk = await w.runCmd(repo, ['observe']);
  const agOk = await w.runCmd(repo, ['agents', '--json']);
  git(repo, ['switch', '-c', 'change']);
  writeFileSync(join(repo, 'note.txt'), 'change\n');
  git(repo, ['add', 'note.txt']);
  git(repo, ['commit', '-m', 'Change']);
  const verOk = await w.runCmd(repo, ['verify', 'plan']);
  assert.equal(JSON.parse(uiOk.stdout).journal, 'collected');
  assert.equal(obsOk.exit, EXIT.passed, obsOk.stdout);
  assert.equal(JSON.parse(agOk.stdout).inEffect.state, 'read');
  assert.equal(verOk.exit, EXIT.passed, verOk.stdout);
});

test('V1.378 P87 small cures: bare clone in deliver, agents without temrax init, and keys list', async (t) => {
  const w = makeTempWorkspace(t);

  // 1. deliver in bare clone vs non-Git folder
  const bare = makePopulatedBare(w.root, 'bare-deliver');
  const bareDel = await w.runCmd(bare, ['deliver']);
  assert.equal(bareDel.exit, EXIT.refused);
  assert.equal(JSON.parse(bareDel.stdout).refusal, 'checkout_refused');
  assert.match(JSON.parse(bareDel.stdout).message, /bare Git repository/iu);

  const nonGit = join(w.root, 'plain-dir');
  mkdirSync(nonGit, { recursive: true });
  const nonGitDel = await w.runCmd(nonGit, ['deliver']);
  assert.equal(nonGitDel.exit, EXIT.refused);
  assert.match(JSON.parse(nonGitDel.stdout).message, /not a Git repository/iu);

  // 2. agents in repo with origin/main but without temrax init
  const uninitBare = join(w.root, 'uninit.git');
  const uninitRepo = join(w.root, 'uninit');
  mkdirSync(uninitBare, { recursive: true });
  mkdirSync(uninitRepo, { recursive: true });
  git(uninitBare, ['init', '--bare', '-b', 'main']);
  git(uninitRepo, ['init', '-b', 'main']);
  writeFileSync(join(uninitRepo, 'README.md'), 'hi\n');
  git(uninitRepo, ['add', '.']);
  git(uninitRepo, ['commit', '-m', 'init']);
  git(uninitRepo, ['remote', 'add', 'origin', uninitBare]);
  git(uninitRepo, ['push', '-u', 'origin', 'main']);
  git(uninitRepo, ['remote', 'set-head', 'origin', '--auto']);

  const agUninit = await w.runCmd(uninitRepo, ['agents', '--json']);
  assert.equal(agUninit.exit, EXIT.passed);
  assert.match(JSON.parse(agUninit.stdout).inEffect.next, /temrax init/u);

  // 3. keys list refusal mentions plain temrax keys and keeps security warning
  const keysList = await w.runCmd(uninitRepo, ['keys', 'list']);
  assert.equal(keysList.exit, EXIT.refused);
  assert.equal(JSON.parse(keysList.stdout).refusal, 'unknown_command');
  assert.match(JSON.parse(keysList.stdout).message, /no subcommand to list keys/iu);
  assert.match(JSON.parse(keysList.stdout).message, /never goes on the command line/iu);
});

test('V1.378 P88: agents models --refresh asks all configured vendors in parallel and prints one stderr notice first', async (t) => {
  const w = makeTempWorkspace(t);
  const bare = makePopulatedBare(w.root, 'models-repo');
  const repo = join(w.root, 'models-clone');
  git(w.root, ['clone', bare, repo]);

  // Barrier: all 3 vendor requests must be in-flight simultaneously before any resolves.
  // A sequential implementation would hit the 1500ms guard and fail immediately.
  let inFlight = 0;
  let maxConcurrent = 0;
  const startedUrls: string[] = [];
  const allThreeStarted = Promise.withResolvers<void>();
  let stderrAtFirstRequest = '';
  const errStart = w.output.stderr.length;

  const host = {
    ...w.host,
    environment: {
      ...w.host.environment,
      TEMRAX_ANTHROPIC_API_KEY: 'dummy-anthropic-not-real',
      TEMRAX_GOOGLE_API_KEY: 'dummy-google-not-real',
      TEMRAX_OPENAI_API_KEY: 'dummy-openai-not-real',
    },
    transport: async (url: string) => {
      if (startedUrls.length === 0) stderrAtFirstRequest = w.output.stderr.slice(errStart);
      startedUrls.push(url);
      inFlight += 1;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      if (startedUrls.length === 3) allThreeStarted.resolve();
      await Promise.race([
        allThreeStarted.promise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('vendor requests were not started in parallel')), 1500),
        ),
      ]);
      inFlight -= 1;
      if (url.includes('googleapis'))
        return Response.json({
          models: [
            { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
          ],
        });
      return Response.json({
        data: [{ id: url.includes('anthropic') ? 'claude-sonnet-5-6' : 'gpt-6.3-astra' }],
        has_more: false,
      });
    },
  };

  const exit = await inDir(repo, () => run(['agents', 'models', '--refresh'], host));
  assert.equal(exit, EXIT.passed, w.lines.at(-1));
  assert.equal(startedUrls.length, 3);
  assert.equal(maxConcurrent, 3);
  assert.match(
    stderrAtFirstRequest,
    /Claude Code, Codex, Antigravity, Anthropic API, OpenAI API, Google API/u,
  );
  assert.match(stderrAtFirstRequest, /15 seconds/u);
  assert.ok(!stderrAtFirstRequest.includes('dummy-'));

  // Clients-only refresh (no API keys configured): names only clients and 10 seconds
  const errStart2 = w.output.stderr.length;
  const exit2 = await inDir(repo, () => run(['agents', 'models', '--refresh'], w.host));
  assert.equal(exit2, EXIT.passed, w.lines.at(-1));
  const err2 = w.output.stderr.slice(errStart2);
  assert.match(
    err2,
    /Looking up model lists from Claude Code, Codex, Antigravity \(waiting at most 10 seconds per client\)\./u,
  );
  assert.doesNotMatch(err2, /OpenAI API/u);
});

test('V1.378 R1 Finding 1: shell-unsafe branch names are omitted and shellWord quotes safe non-plain branches', (t) => {
  const w = makeTempWorkspace(t);
  const unsafeRepo = join(w.root, 'unsafe-branch');
  mkdirSync(unsafeRepo, { recursive: true });
  git(unsafeRepo, ['init', '-b', 'topic-$(id)']);

  const unsafeDiag = diagnoseMissingOrigin(unsafeRepo, gitPath());
  assert.equal(unsafeDiag.kind, 'no_commits');
  assert.equal(unsafeDiag.branch, null);
  const unsafeStep = missingOriginNextStep(unsafeDiag);
  assert.ok(!unsafeStep.next.includes('$(id)'), unsafeStep.next);
  assert.ok(!unsafeStep.next.includes('topic-'), unsafeStep.next);
  assert.match(unsafeStep.next, /push your branch/u);

  // Defense in depth: passing an unsafe branch directly into missingOriginNextStep also omits it.
  const directUnsafe = missingOriginNextStep({
    kind: 'no_origin',
    hasConfig: true,
    hasOrigin: false,
    branch: 'topic-$(id)',
  });
  assert.ok(!directUnsafe.next.includes('$(id)'), directUnsafe.next);
  assert.match(directUnsafe.next, /push your branch/u);

  // Safe non-plain branch name is quoted via shellWord without nested double quotes.
  const quotedStep = missingOriginNextStep({
    kind: 'no_commits',
    hasConfig: true,
    hasOrigin: true,
    branch: 'topic(1)',
  });
  assert.ok(quotedStep.next.includes('git push -u origin "topic(1)"'), quotedStep.next);
  assert.ok(!quotedStep.next.includes('""'), quotedStep.next);
});

test('V1.378 R1 Finding 2: agents apply on a normal unborn main uses the unified no_commits advice', async (t) => {
  const w = makeTempWorkspace(t);
  const bare = join(w.root, 'unborn-origin.git');
  const repo = join(w.root, 'unborn-repo');
  mkdirSync(bare, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(bare, ['init', '--bare', '-b', 'main']);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['remote', 'add', 'origin', bare]);
  writeProjectFiles(repo, true);

  const applyRes = await w.runCmd(repo, [
    'agents',
    'apply',
    '--setup',
    'review',
    '--writers',
    'claude',
  ]);
  assert.equal(applyRes.exit, EXIT.passed, applyRes.stdout);
  assert.match(
    applyRes.stdout,
    /This repository has no commits yet\. Add your project files, review "git status", make the first commit, push the main branch with "git push -u origin main" and run "git remote set-head origin --auto"\./u,
  );
  assert.doesNotMatch(applyRes.stdout, /git add .*temrax\.config\.json/u);
  assert.doesNotMatch(applyRes.stdout, /git remote set-head origin main/u);
});

test('V1.378 R1 Finding 3: keys set attaches wait notice to each bounded page request and prints at most once', async (t) => {
  const key = 'openai-paginated-wait-key-1';
  const page1 = JSON.stringify({ data: [{ id: 'gpt-5' }], has_more: true, last_id: 'gpt-5' });
  const page2 = JSON.stringify({ data: [{ id: 'gpt-6' }], has_more: false });

  // Case A: two pages each taking 2s (4s total > 3s, each request < 3s) -> 0 bytes on stderr.
  {
    const w = makeWorld(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const p1Start = Promise.withResolvers<void>();
    const p1Gate = Promise.withResolvers<Response>();
    const p2Start = Promise.withResolvers<void>();
    const p2Gate = Promise.withResolvers<Response>();
    let call = 0;
    const done = run(['keys', 'set', 'openai'], {
      ...w.host,
      terminal: () => ({ show() {}, ask: async () => null, askHidden: async () => key }),
      transport() {
        call += 1;
        if (call === 1) {
          p1Start.resolve();
          return p1Gate.promise;
        }
        p2Start.resolve();
        return p2Gate.promise;
      },
    });
    await Promise.race([
      p1Start.promise,
      done.then((code) => {
        assert.fail(`keys set exited early (${code}): ${w.lines.at(-1)}`);
      }),
    ]);
    t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS - 1000);
    assert.equal(w.output.stderr, '');
    p1Gate.resolve(new Response(page1, { status: 200 }));
    await p2Start.promise;
    t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS - 1000);
    assert.equal(w.output.stderr, '');
    p2Gate.resolve(new Response(page2, { status: 200 }));
    assert.equal(await done, EXIT.passed);
    assert.equal(w.output.stderr, '');
    t.mock.timers.reset();
  }

  // Case B: two slow pages (each >= 3s) -> exactly ONE wait line naming 15s per answer.
  {
    const w = makeWorld(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const p1Start = Promise.withResolvers<void>();
    const p1Gate = Promise.withResolvers<Response>();
    const p2Start = Promise.withResolvers<void>();
    const p2Gate = Promise.withResolvers<Response>();
    let call = 0;
    const done = run(['keys', 'set', 'openai'], {
      ...w.host,
      terminal: () => ({ show() {}, ask: async () => null, askHidden: async () => key }),
      transport() {
        call += 1;
        if (call === 1) {
          p1Start.resolve();
          return p1Gate.promise;
        }
        p2Start.resolve();
        return p2Gate.promise;
      },
    });
    await Promise.race([
      p1Start.promise,
      done.then((code) => {
        assert.fail(`keys set exited early (${code}): ${w.lines.at(-1)}`);
      }),
    ]);
    t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS);
    assert.equal(
      w.output.stderr,
      'Waiting for api.openai.com, up to 15 seconds for each answer.\n',
    );
    p1Gate.resolve(new Response(page1, { status: 200 }));
    await p2Start.promise;
    t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS);
    assert.equal(
      w.output.stderr,
      'Waiting for api.openai.com, up to 15 seconds for each answer.\n',
    );
    p2Gate.resolve(new Response(page2, { status: 200 }));
    assert.equal(await done, EXIT.passed);
    t.mock.timers.reset();
  }
});

test('agents delivery steps quote shell-special branches and fall back when no shell word exists', () => {
  const baseApplied = (next: Applied['next']): Applied => ({
    changes: [],
    notices: [],
    matrix: {
      schemaVersion: 11,
      gate: 'required',
      setup: 'verify',
      matrix: [],
      agents: [],
      pairings: [],
      shares: [],
      limits: { maxBudgetUsd: 0, budgetPolicy: 'stop', timeoutMs: 0 },
      hints: [],
    },
    fingerprint: '123456789abc',
    main: 'main',
    inEffect: false,
    next,
  });

  // Special shell characters (& and parentheses) must be double-quoted via shellWord.
  for (const branch of ['fix&calc', 'fix(ui)']) {
    const steps = deliverySteps(
      baseApplied({ kind: 'pr', branch, isReviewed: false, needsQa: false, github: true }),
    );
    const commands = steps.filter((s) => s.kind === 'command').map((s) => s.text);
    assert.ok(
      commands.includes(`git switch -c "${branch}"`),
      `expected quoted switch for ${branch}, got: ${JSON.stringify(commands)}`,
    );
    assert.ok(
      commands.includes(`git push -u origin "${branch}"`),
      `expected quoted push for ${branch}, got: ${JSON.stringify(commands)}`,
    );
    assert.ok(!commands.includes(`git switch -c ${branch}`));
    assert.ok(!commands.includes(`git push -u origin ${branch}`));
  }

  // Plain branches stay unquoted.
  {
    const commands = deliverySteps(
      baseApplied({
        kind: 'pr',
        branch: 'temrax-agents',
        isReviewed: false,
        needsQa: false,
        github: true,
      }),
    )
      .filter((s) => s.kind === 'command')
      .map((s) => s.text);
    assert.ok(commands.includes('git switch -c temrax-agents'));
    assert.ok(commands.includes('git push -u origin temrax-agents'));
  }

  // Unsafe branches (no shellWord) never appear in copyable commands; push falls back to git push.
  {
    const unsafe = 'fix-$(id)';
    const steps = deliverySteps(
      baseApplied({ kind: 'pr', branch: unsafe, isReviewed: false, needsQa: false, github: true }),
    );
    const commands = steps.filter((s) => s.kind === 'command').map((s) => s.text);
    assert.ok(
      commands.every((line) => !line.includes(unsafe)),
      `unsafe branch leaked into commands: ${JSON.stringify(commands)}`,
    );
    assert.ok(commands.includes('git push'));
    const lines = deliveryLines(
      baseApplied({ kind: 'pr', branch: unsafe, isReviewed: false, needsQa: false, github: true }),
    ).join('\n');
    assert.ok(!lines.includes(`git switch -c ${unsafe}`));
    assert.ok(!lines.includes(`git push -u origin ${unsafe}`));
  }

  // Local-only setup prose also quotes shell-special branches via shellWord.
  {
    const lines = deliveryLines(
      baseApplied({
        kind: 'setup',
        files: ['temrax.config.json'],
        firstPush: { branch: 'fix&calc', pushBeforeSetup: false, hasOrigin: false },
      }),
    ).join('\n');
    assert.ok(lines.includes('git push -u origin "fix&calc"'), lines);
    assert.ok(lines.includes('git remote set-head origin "fix&calc"'), lines);
  }
});
