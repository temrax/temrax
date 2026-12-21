// `temrax review --vcs github` without a helper or a client executable: GitHub answers with recorded
// answers through the host's seam, Git's object read runs as a plain child process, and the
// Responses API answers through a stub transport. Records and reports stay in the local records
// repository, a working repository as Temrax's own main folder is. The initial pair is the merge
// base of the platform's base tip and the head, then the head; the gate's validity rule judges the
// record against the tip. Repositories, records, accounts and keys are invented.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { judgePreliminary } from '@temrax/gate';
import { contractHead } from '../../gate/test/support/world.ts';
import { loadConfig } from '@temrax/core/config';
import { releasedPaths, verdictValidity } from '@temrax/review';
import type { ReviewView } from '@temrax/router';
import { parseGovernanceRecord } from '@temrax/schema/governance';
import type { Verdict } from '@temrax/schema/governance';
import type { Execution } from '@temrax/supervisor/execution';
import { mergeCommit } from '@temrax/vcs-github';
import { changedPaths, gitGovernanceStore, storeContract } from '@temrax/verify';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { pairViews } from '../src/gate-views.ts';
import { readJobView } from '../src/job-run.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { json, message, reasoning, response } from '../../router/test/support/openai.ts';
import { ok, platform, pullAnswer } from '../../vcs-github/test/support/world.ts';
import { gitPath, KEY_NAME, makeWorld, MODEL, RELEASE } from './support/world.ts';
import type { World } from './support/world.ts';

const PULL = 7;
const NAME = 'example-org/example-repo';
const API_MODEL = 'gpt-6.1-sol';
const OPENAI_KEY = 'TEMRAX_EXAMPLE_OPENAI_KEY';
const PROMPT = 'Review the change to example.ts and answer with a verdict line.';
const ANSWER = 'VERDICT: APPROVE';

// A version-6 configuration that sets up only review: an OpenAI reviewer over the Responses API
// for a Claude author, whose family needs a profile of its own; both providers released.
const CONFIG = {
  schemaVersion: 6,
  router: {
    route: 'api-first',
    assignments: [{ role: 'code-review', profiles: ['sol'] }],
    maxBudgetUsd: 2,
    timeoutMs: 120000,
  },
  models: [
    { id: 'claude-author', provider: 'anthropic', family: 'claude', model: MODEL, effort: 'high' },
    { id: 'sol', provider: 'openai', family: 'gpt', model: API_MODEL, effort: 'high' },
  ],
  credentials: {
    names: [
      { provider: 'anthropic', name: KEY_NAME },
      { provider: 'openai', name: OPENAI_KEY },
    ],
  },
  security: { providerData: RELEASE },
  review: { familyPolicy: [{ role: 'code-review', policy: 'other-family' }], rounds: 2 },
  mergeGovernance: { verdict: { effectLevel: 'required' } },
};

// Git's object read as a plain child process: no supervisor, no helper.
const plainExecution: Execution = (command) =>
  new Promise((resolve) => {
    const child = spawn(command.executable, [...command.args], {
      cwd: command.cwd,
      env: { ...command.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    const done = (started: boolean, code: number | null) =>
      resolve({
        started,
        code,
        stdout,
        stderr,
        aborted: false,
        expired: false,
        confirmedEnd: true,
      });
    child.on('error', () => done(false, null));
    child.on('close', (code) => done(true, code));
    child.stdin.end(command.input);
  });

function git(directory: string, args: readonly string[]): string {
  return execFileSync(gitPath(), ['-C', directory, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
  }).trim();
}

interface Platform {
  readonly world: World;
  readonly host: Host;
  /** The tip of the base branch the platform answers with. */
  tip: string;
  head: string;
  /** How many requests reached the Responses API. */
  readonly api: { requests: number };
  /** A commit on `parent` changing `files`, in the records repository. */
  commitOn(parent: string, files: Readonly<Record<string, string>>): string;
  args(subcommand: 'run' | 'status', extra?: readonly string[]): string[];
  last(): Record<string, any>;
  verdicts(): Verdict[];
  /** The gate's validity rule for a record, with the inputs the gate composes for it now. */
  validity(record: Verdict): Promise<ReturnType<typeof verdictValidity>>;
}

function onPlatform(t: TestContext, config = CONFIG): Platform {
  const world = makeWorld(t, { config });
  const api = { requests: 0 };
  const state = { tip: world.base, head: world.candidate };
  const github = platform({
    read: () => ok(pullAnswer({ headRefOid: state.head, baseRef: { target: { oid: state.tip } } })),
  });
  const host: Host = {
    ...world.host,
    environment: { ...world.host.environment, [OPENAI_KEY]: 'invented-openai-value-never-real' },
    execution: () => plainExecution,
    github: () => github.runner,
    transport: async (url, init) => {
      const body =
        typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url.endsWith('/responses/input_tokens'))
        return json({ object: 'response.input_tokens', input_tokens: 1000 });
      if (url.endsWith('/responses')) {
        api.requests += 1;
        return json(
          response(API_MODEL, [reasoning, message(ANSWER)], {
            tools: body.tools as readonly unknown[],
            effort: 'high',
          }),
        );
      }
      return json({ error: { code: 'not_found' } }, 404);
    },
  };
  const records = { repository: world.repository, git: gitPath() };
  let count = 0;
  // The view of a pair under the release rules of the configuration at the tip, as the gate reads.
  const viewOf = async (base: string, head: string, provider: string): Promise<ReviewView> => {
    const config = await loadConfig({
      source: {
        kind: 'base',
        repository: world.repository,
        commit: state.tip,
        gitExecutable: gitPath(),
      },
    });
    const read = await readJobView(
      host,
      placesOf(world.home),
      { repository: world.repository, base, candidate: head, git: gitPath() },
      config,
      Date.now() + 60000,
      provider,
    );
    if ('cause' in read) throw new Error(read.cause);
    return read.view;
  };
  return {
    world,
    host,
    get tip() {
      return state.tip;
    },
    set tip(value: string) {
      state.tip = value;
    },
    get head() {
      return state.head;
    },
    set head(value: string) {
      state.head = value;
    },
    api,
    commitOn(parent, files) {
      count += 1;
      const branch = `moved-${count}`;
      git(world.repository, ['branch', '--quiet', branch, parent]);
      git(world.repository, ['checkout', '--quiet', branch]);
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(world.repository, path)), { recursive: true });
        writeFileSync(join(world.repository, path), text);
      }
      git(world.repository, ['add', '--all']);
      git(world.repository, [
        '-c',
        'user.name=Example Author',
        '-c',
        'user.email=author@example.invalid',
        'commit',
        '--quiet',
        '--message',
        'another delivery',
      ]);
      const commit = git(world.repository, ['rev-parse', 'HEAD']);
      git(world.repository, ['checkout', '--quiet', 'main']);
      return commit;
    },
    args(subcommand, extra = []) {
      const common = [
        'review',
        subcommand,
        '--vcs',
        'github',
        '--gh',
        join(world.root, 'gh-stand-in'),
        '--repository',
        world.repository,
        '--repository-name',
        NAME,
        '--pull-request',
        String(PULL),
        '--role',
        'code-review',
        '--git',
        gitPath(),
      ];
      if (subcommand === 'status') return [...common, ...extra];
      const round = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      return [
        ...common,
        '--authors',
        world.file(
          `authors-${round}.json`,
          JSON.stringify({
            candidate: state.head,
            entries: [{ kind: 'author', family: 'claude', model: MODEL }],
          }),
        ),
        '--prompt-file',
        world.file(`prompt-${round}.txt`, PROMPT),
        '--result',
        join(world.root, `result-${round}.json`),
        ...extra,
      ];
    },
    last: () => JSON.parse(world.lines.at(-1)!) as Record<string, any>,
    verdicts() {
      const ref = 'refs/temrax/verdicts';
      if (git(world.repository, ['for-each-ref', ref]) === '') return [];
      return git(world.repository, ['ls-tree', '--name-only', ref])
        .split('\n')
        .map((name) =>
          parseGovernanceRecord(git(world.repository, ['show', `${ref}:${name}`]), 'verdict'),
        );
    },
    async validity(record) {
      const { binding } = record;
      const view = await viewOf(binding.base, binding.head, record.profile.used.provider);
      return verdictValidity(record, {
        head: state.head,
        base: state.tip,
        view: { sha256: view.sha256, paths: releasedPaths(view) },
        baseChanges: await changedPaths(records, binding.base, state.tip),
        headChanges: await changedPaths(records, binding.head, state.head),
      });
    },
  };
}

test('the gate counts the stored app verdict and a change of viewer stops its report', async (t) => {
  const config = {
    ...CONFIG,
    ...teamProject,
    review: { ...CONFIG.review, required: [{ role: 'code-review', paths: 'repository' }] },
    mergeGovernance: { ...CONFIG.mergeGovernance, ...teamProject.mergeGovernance },
  };
  const p = onPlatform(t, config);
  const { world } = p;
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ format: 'pem', type: 'pkcs1' })
    .toString();
  const keyFile = world.file('disposable-review-material', key);
  const token = 'invented-installation-value';
  const args = (extra: string[] = []) => {
    const argv = p.args('run', extra);
    argv.splice(argv.indexOf('--gh'), 2, '--github-app-id', '56', '--github-app-key', keyFile);
    return argv;
  };
  const login = 'toy-owner[bot]';
  const viewers = ['toy-owner[Bot]', login, login, 'other[bot]'];
  const providerRequests: string[] = [];
  let pulls = 0;
  const host: Host = {
    ...p.host,
    now: () => new Date(0),
    transport: async (url, init) => {
      if (!url.startsWith('https://api.github.com/')) {
        providerRequests.push(String(init.body));
        return p.host.transport(url, init);
      }
      if (url.endsWith('/installation'))
        return Response.json({ id: 41, app_id: 56, app_slug: 'toy-owner', suspended_at: null });
      if (url.endsWith('/access_tokens'))
        return Response.json({ token, expires_at: '1970-01-01T01:00:00Z' }, { status: 201 });
      const { query } = JSON.parse(String(init.body));
      if (query === 'query { viewer { login } }')
        return Response.json({ data: { viewer: { login: viewers.shift() ?? login } } });
      pulls++;
      return new Response(
        pullAnswer({ headRefOid: world.candidate, baseRef: { target: { oid: p.tip } } }),
      );
    },
  };

  // The malformed viewer stops even the pull read and provider preflight.
  assert.equal(await run(args(), host), EXIT.refused);
  assert.equal(p.last().refusal, 'vcs_refused');
  assert.equal(pulls, 0);
  assert.equal(providerRequests.length, 0);
  assert.deepEqual(p.verdicts(), []);

  // The installation opens and writes as the same bot. The report sees a different login.
  const probe = join(world.root, 'review-probe.json');
  const write = args(['--probe-record', probe]);
  assert.equal(await run(write, host), EXIT.refused);
  assert.equal(p.last().refusal, 'account_mismatch');
  assert.equal(git(world.repository, ['for-each-ref', 'refs/temrax/reports']), '');
  const records = { repository: world.repository, git: gitPath() };
  const stored = await gitGovernanceStore(records, 'verdict').list();
  assert.equal(stored.length, 1);
  const { record, digest } = stored[0]!;
  assert.equal(record.schemaVersion, 3);
  assert.deepEqual(record.team, { account: login });

  assert.equal(await run(args(), host), EXIT.passed);
  assert.equal(p.last().status, 'current');
  assert.equal(p.last().record.digest, digest);
  assert.equal(p.api.requests, 1);
  const report = git(world.repository, ['show', `refs/temrax/reports/${PULL}:${digest}.md`]);
  const result = readFileSync(write[write.indexOf('--result') + 1]!, 'utf8');
  const output = JSON.stringify([
    world.lines,
    world.output,
    stored,
    report,
    result,
    readFileSync(probe, 'utf8'),
    providerRequests,
  ]);
  for (const forbidden of [token, key.split('\n')[1]!, 'disposable-review-material'])
    assert.ok(!output.includes(forbidden));

  const judgement = await gateJudgement(p, host);
  assert.deepEqual(judgement.counted.verdicts, [digest], JSON.stringify(judgement.reasons));
});

async function gateJudgement(p: Platform, host: Host) {
  const records = { repository: p.world.repository, git: gitPath() };
  const contract = await storeContract(
    { ...records, ref: 'refs/temrax/contracts' },
    contractHead({ risks: [], surfaces: [] }),
    [],
  );
  const merged = await mergeCommit(records, p.tip, p.head);
  assert.ok('commit' in merged, 'the review fixture must merge without conflicts');
  const gate = await judgePreliminary({
    git: records,
    subject: {
      repository: NAME,
      pullRequest: PULL,
      base: p.tip,
      head: p.head,
      merge: merged.commit,
    },
    contract,
    green: null,
    verification: null,
    viewOf: pairViews(host, placesOf(p.world.home), records),
  });
  assert.equal(gate.status, 'judged');
  return gate.judgement;
}

test('two changes to a dependency require fresh verdicts for the same head and only the latest counts', async (t) => {
  const config = {
    ...CONFIG,
    review: { ...CONFIG.review, required: [{ role: 'code-review', paths: 'repository' }] },
  };
  const p = onPlatform(t, config);
  const base = p.commitOn(p.world.base, {
    'packages/a/src/x.ts': 'export const x = 1;\n',
    'packages/b/src/y.ts': 'export const y = 2;\n',
    'packages/c/src/z.ts': 'export const z = 3;\n',
  });
  p.tip = base;
  p.head = p.commitOn(base, {
    'packages/a/src/x.ts': "import { y } from '@temrax/b';\nexport const x = y;\n",
  });
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.last().status, 'written');
  const { digest } = p.last().record;

  p.tip = p.commitOn(base, { 'packages/c/src/z.ts': 'export const z = 4;\n' });
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.last().status, 'current');
  assert.equal(p.last().record.digest, digest);
  assert.deepEqual((await gateJudgement(p, p.host)).counted.verdicts, [digest]);

  p.tip = p.commitOn(base, { 'packages/b/src/y.ts': 'export const y = 4;\n' });
  const validity = await p.validity(p.verdicts()[0]!);
  assert.equal(validity.status, 'stale');
  assert.deepEqual(validity.reasons, [
    { code: 'base_moved_in_view', paths: ['packages/b/src/y.ts'] },
  ]);
  const stale = await gateJudgement(p, p.host);
  assert.ok(
    stale.reasons.some((reason) => reason.code === 'record_stale' && reason.record === digest),
  );
  let prior = digest;
  for (const round of [2, 3]) {
    if (round === 3) p.tip = p.commitOn(p.tip, { 'packages/b/src/y.ts': 'export const y = 5;\n' });
    assert.deepEqual((await gateJudgement(p, p.host)).counted.verdicts, []);
    assert.equal(await run(p.args('status'), p.host), EXIT.passed);
    assert.equal(p.last().reviewBase, p.tip);
    assert.equal(p.last().plan.round, round);
    assert.deepEqual(p.last().plan.delta, ['packages/b/src/y.ts']);
    assert.deepEqual(p.last().plan.scope, [
      'base:packages/a/src/x.ts',
      'base:packages/b/src/y.ts',
      'candidate:packages/a/src/x.ts',
      'candidate:packages/b/src/y.ts',
    ]);
    assert.equal(p.api.requests, round - 1);
    assert.equal(await run(p.args('run'), p.host), EXIT.passed);
    const current = p.last().record;
    assert.equal(current.round, round);
    assert.notEqual(current.digest, prior);
    const { binding } = p.verdicts().find((v) => v.binding.assignment.round === round)!;
    assert.equal(binding.base, p.tip);
    assert.equal(binding.head, p.head);
    assert.deepEqual((await gateJudgement(p, p.host)).counted.verdicts, [current.digest]);
    assert.equal(await run(p.args('status'), p.host), EXIT.passed);
    assert.equal(p.last().reviewBase, p.tip);
    assert.equal(p.last().plan.status, 'current');
    prior = current.digest;
  }

  // Even a byte-identical patch on a different commit cannot reuse this refresh.
  const interim = p.commitOn(p.head, { 'packages/a/src/x.ts': 'export const x = 2;\n' });
  p.head = p.commitOn(interim, {
    'packages/a/src/x.ts': "import { y } from '@temrax/b';\nexport const x = y;\n",
  });
  const mismatch = await gateJudgement(p, p.host);
  assert.deepEqual(mismatch.counted.verdicts, []);
  assert.ok(mismatch.reasons.some((r) => r.code === 'record_stale' && r.record === prior));
  assert.equal(await run(p.args('run'), p.host), EXIT.refused);
  assert.equal(p.last().refusal, 'base_moved_in_view');
  assert.equal(p.api.requests, 3);

  // Including a moved base in a new head costs the second head, even after three records.
  for (const [value, expected] of [
    [6, EXIT.passed],
    [7, EXIT.domainBlocked],
  ] as const) {
    p.tip = p.commitOn(p.tip, { 'packages/b/src/y.ts': 'export const y = ' + value + ';\n' });
    p.head = p.commitOn(p.tip, {
      'packages/a/src/x.ts':
        "import { y } from '@temrax/b';\nexport const x = y + " + value + ';\n',
    });
    const last = p.verdicts().find((v) => v.binding.assignment.round === (value === 6 ? 3 : 4))!;
    const both = await p.validity(last);
    assert.equal(both.status, 'stale');
    assert.deepEqual(
      both.reasons.map((r) => r.code),
      ['head_changed', 'base_moved_in_view'],
    );
    assert.equal(await run(p.args('run'), p.host), expected);
    if (expected === EXIT.passed) assert.equal(p.last().record.round, 4);
    else assert.equal(p.last().reason.code, 'rounds_exhausted');
    assert.equal(p.api.requests, 4);
  }
});

test('disjoint base movement cannot start the first review or refresh a changed head', async (t) => {
  const p = onPlatform(t);
  p.tip = p.commitOn(p.tip, { 'other.ts': 'export const other = 1;\n' });
  p.head = p.commitOn(p.tip, { 'example.ts': 'export const example = 2;\n' });
  const moved = p.commitOn(p.tip, { 'other.ts': 'export const other = 3;\n' });
  const base = p.tip;
  p.tip = moved;
  for (const previous of [false, true]) {
    if (previous) {
      p.tip = base;
      assert.equal(await run(p.args('run'), p.host), EXIT.passed);
      p.head = p.commitOn(p.head, { 'example.ts': 'export const example = 6;\n' });
      p.tip = moved;
    }
    assert.equal(await run(p.args('run'), p.host), EXIT.refused);
    assert.equal(p.last().refusal, 'base_moved_in_view');
    assert.equal(p.api.requests, previous ? 1 : 0);
  }
});

test('team review requires CI, the attesting login at report and reuse, and an attested first role', async (t) => {
  const file = 'temrax.config.json';
  const config = {
    ...CONFIG,
    ...teamProject,
    security: { providerData: RELEASE.map((entry) => ({ ...entry, exclude: [file] })) },
    router: {
      ...CONFIG.router,
      assignments: [...CONFIG.router.assignments, { role: 'second', profiles: ['sol'] }],
    },
    review: {
      ...CONFIG.review,
      familyPolicy: [...CONFIG.review.familyPolicy, { role: 'second', policy: 'other-model' }],
    },
    mergeGovernance: { ...CONFIG.mergeGovernance, ...teamProject.mergeGovernance },
  };
  const p = onPlatform(t, config);
  const legacy = PULL + 1;
  const other = platform({
    read: () =>
      ok(
        pullAnswer({
          number: legacy,
          headRefOid: p.world.candidate,
          baseRef: { target: { oid: p.tip } },
        }),
      ),
  });
  let login = 'Example-Developer';
  let accountReads = 0;
  const host: Host = {
    ...p.host,
    github: (gh) => ({
      async run(args, input, limit) {
        if (args.some((field) => field.includes('viewer'))) {
          assert.deepEqual(args, [
            'api',
            'graphql',
            '--hostname',
            'github.com',
            '-f',
            'query=query { viewer { login } }',
          ]);
          // The credential changes between attesting and reporting the new verdict.
          const acting = ++accountReads === 2 ? 'Someone-Else' : login;
          return {
            exit: 0,
            stdout: Buffer.from(JSON.stringify({ data: { viewer: { login: acting } } })),
          };
        }
        const runner = args.includes(`number=${legacy}`) ? other.runner : p.host.github!(gh);
        return runner.run(args, input, limit);
      },
    }),
  };
  assert.equal(await run(p.args('run', ['--ci', 'none']), host), EXIT.refused);
  assert.equal(p.last().refusal, 'team_ci_required');
  assert.equal(p.api.requests, 0);
  assert.equal(accountReads, 0);
  assert.equal(await run(p.args('run', ['--ci', 'github-actions']), host), EXIT.refused);
  assert.equal(p.last().refusal, 'account_mismatch');
  assert.equal(git(p.world.repository, ['for-each-ref', 'refs/temrax/reports']), '');
  const first = p.verdicts()[0]!;
  assert.equal(first.schemaVersion, 3);
  assert.deepEqual(first.team, { account: login });
  login = 'Someone-Else';
  assert.equal(await run(p.args('run'), host), EXIT.refused);
  assert.equal(p.last().refusal, 'account_mismatch');
  login = 'example-developer';
  assert.equal(await run(p.args('run', ['--ci', 'github-actions']), host), EXIT.passed);
  assert.equal(p.last().status, 'current');
  assert.deepEqual(p.last().report, { status: 'reported' });
  assert.equal(p.api.requests, 1);

  // The same effective first review on a second pull request predates team attestation.
  await gitGovernanceStore({ repository: p.world.repository, git: gitPath() }, 'verdict').add({
    ...first,
    binding: { ...first.binding, pullRequest: legacy },
    schemaVersion: 1,
    team: null,
  });
  const review = (pull: number, role: string) => {
    const args = p.args('run');
    args[args.indexOf('--pull-request') + 1] = String(pull);
    args[args.indexOf('--role') + 1] = role;
    return run(args, host);
  };
  assert.equal(await review(legacy, 'code-review'), EXIT.refused, JSON.stringify(p.last()));
  assert.equal(p.last().refusal, 'account_mismatch');
  assert.equal(await review(legacy, 'second'), EXIT.refused, JSON.stringify(p.last()));
  assert.equal(p.last().refusal, 'account_missing');
  assert.equal(p.api.requests, 1);
  assert.equal(await review(PULL, 'second'), EXIT.passed, JSON.stringify(p.last()));
  assert.equal(p.last().status, 'written');

  await t.test('a single-user base still requires the attesting account to report', async () => {
    p.tip = p.commitOn(p.world.base, {
      [file]: JSON.stringify({ ...CONFIG, security: config.security }),
    });
    login = 'Someone-Else';
    assert.equal(await review(PULL, 'code-review'), EXIT.refused);
    assert.equal(p.last().refusal, 'account_mismatch');
    login = 'Example-Developer';
    assert.equal(await review(PULL, 'code-review'), EXIT.passed);
    assert.equal(p.last().status, 'current');
    assert.deepEqual(p.last().report, { status: 'repeated' });
  });

  await t.test('a single-user base refuses to plan reuse for another account', async () => {
    login = 'Someone-Else';
    assert.equal(await run(p.args('status', ['--ci', 'none']), host), EXIT.refused);
    assert.equal(p.last().refusal, 'account_mismatch');
  });

  await t.test('a single-user base plans reuse for the attesting account', async () => {
    login = 'Example-Developer';
    assert.equal(await run(p.args('status', ['--ci', 'none']), host), EXIT.passed);
    assert.equal(p.last().plan.status, 'current');
  });
});

test('review on GitHub: the record binds the merge base and the head; main moving outside the view keeps it effective', async (t) => {
  const p = onPlatform(t);
  // Another delivery lands on main after the pull request branched: the tip is no ancestor of the
  // head, and it changes no path of the review.
  p.tip = p.commitOn(p.world.base, { 'docs/other.md': 'another delivery\n' });

  assert.equal(await run(p.args('status'), p.host), EXIT.passed);
  const status = p.last();
  assert.equal(status.base, p.tip);
  assert.equal(status.head, p.world.candidate);
  assert.equal(status.reviewBase, p.world.base);

  assert.equal(await run(p.args('run', ['--ci', 'none']), p.host), EXIT.passed);
  const line = p.last();
  assert.equal(line.status, 'written', JSON.stringify(line));
  assert.equal(line.outcome, 'approve');
  assert.deepEqual(line.report, { status: 'reported' });
  assert.equal(p.api.requests, 1);
  const [verdict, ...more] = p.verdicts();
  assert.deepEqual(more, []);
  assert.equal(verdict!.binding.base, p.world.base);
  assert.equal(verdict!.binding.head, p.world.candidate);
  assert.equal(verdict!.binding.repository, NAME);
  assert.equal(verdict!.binding.pullRequest, PULL);
  // The review saw what the pull request introduces, not main's other change.
  assert.ok(verdict!.binding.view.paths.includes('example.ts'));
  assert.ok(!verdict!.binding.view.paths.includes('docs/other.md'));
  // The report is kept in the records repository; GitHub was only read.
  const digest = (line.record as { digest: string }).digest;
  assert.match(
    git(p.world.repository, ['show', `refs/temrax/reports/${PULL}:${digest}.md`]),
    /^## Temrax review: approved/u,
  );

  // The gate's validity rule: effective against the tip that moved outside the view.
  assert.deepEqual(await p.validity(verdict!), { status: 'effective' });
  // The same pair again is current: no job, no second record.
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.last().status, 'current');
  assert.equal(p.api.requests, 1);

  // Twin: main then changes a path of the view; the record turns stale for the gate, and no round
  // of the same pair runs, since none could count.
  const inside = p.commitOn(p.tip, { 'example.ts': 'export const example = 3;\n' });
  p.tip = inside;
  const stale = await p.validity(verdict!);
  assert.equal(stale.status, 'stale');
  assert.deepEqual(stale.status === 'stale' ? stale.reasons.map((reason) => reason.code) : [], [
    'base_moved_in_view',
  ]);
  assert.equal(await run(p.args('run'), p.host), EXIT.refused);
  assert.equal(p.last().refusal, 'base_moved_in_view');
  assert.equal(p.api.requests, 1);
  assert.equal(p.verdicts().length, 1);
});

test('review checks a stored verdict before the global movement check for a new round', async (t) => {
  const file = 'temrax.config.json';
  const config = {
    ...CONFIG,
    security: { providerData: RELEASE.map((entry) => ({ ...entry, exclude: [file] })) },
  };
  const p = onPlatform(t, config);
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  const record = p.verdicts()[0]!;
  assert.ok(!record.binding.view.paths.includes(file));
  // Only the excluded file changes. The global planning view would refuse this move.
  p.tip = p.commitOn(p.world.base, { [file]: JSON.stringify(config) });
  assert.deepEqual(await p.validity(record), { status: 'effective' });
  assert.equal(await run(p.args('status'), p.host), EXIT.passed);
  assert.equal(p.last().plan.status, 'current');
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.last().status, 'current');

  p.tip = p.commitOn(p.tip, { 'example.ts': 'export const example = 3;\n' });
  assert.equal(await run(p.args('status'), p.host), EXIT.refused);
  assert.equal(p.last().refusal, 'base_moved_in_view');
  assert.equal(p.api.requests, 1);
});

test('review cannot reuse a full view after the base withdraws the provider', async (t) => {
  const p = onPlatform(t);
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  p.tip = p.commitOn(p.world.base, {
    'temrax.config.json': JSON.stringify({ ...CONFIG, security: { providerData: [] } }),
  });
  for (const command of ['status', 'run'] as const) {
    assert.equal(await run(p.args(command), p.host), EXIT.jobBlocked);
    assert.equal(p.last().cause, 'view_refused');
  }
  assert.equal(p.api.requests, 1);
});

test('review on GitHub: main having changed a path of the view refuses before any job; a head that contains the tip reviews from the tip', async (t) => {
  const p = onPlatform(t);
  p.tip = p.commitOn(p.world.base, { 'example.ts': 'export const example = 9;\n' });
  for (const subcommand of ['status', 'run'] as const) {
    assert.equal(await run(p.args(subcommand), p.host), EXIT.refused, subcommand);
    assert.equal(p.last().refusal, 'base_moved_in_view', subcommand);
  }
  assert.equal(p.api.requests, 0);
  assert.deepEqual(p.verdicts(), []);

  // Twin: the tip is the base itself, so the pair is the request's own base and head.
  const q = onPlatform(t);
  assert.equal(await run(q.args('run'), q.host), EXIT.passed);
  assert.equal(q.last().status, 'written');
  assert.equal(q.verdicts()[0]!.binding.base, q.world.base);
  assert.deepEqual(await q.validity(q.verdicts()[0]!), { status: 'effective' });
});

test('single-user review status explains the local default and reads GitHub only when selected', async (t) => {
  const world = makeWorld(t, {
    personal: null,
    config: {
      schemaVersion: 7,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    },
  });
  const { repository, root, home, lines, base, candidate } = world;
  git(repository, ['remote', 'add', 'origin', 'https://github.com/' + NAME + '.git']);
  const args = [
    'review',
    'status',
    '--repository',
    repository,
    '--repository-name',
    NAME,
    '--pull-request',
    String(PULL),
    '--role',
    'code-review',
    '--git',
    gitPath(),
  ];
  const github = platform({
    read: () =>
      ok(
        pullAnswer({ headRefOid: candidate, baseRefOid: base, baseRef: { target: { oid: base } } }),
      ),
  });
  let connections = 0;
  let requests = 0;
  const gh = join(root, 'gh-stand-in');
  const host: Host = {
    ...world.host,
    github: (program) => {
      connections++;
      assert.equal(program, gh);
      return github.runner;
    },
    transport: async () => {
      requests++;
      return assert.fail('no provider call during status');
    },
    execution: (slot) => {
      assert.equal(slot, placesOf(home).gitJobDirectory);
      return plainExecution;
    },
  };
  const snapshot = () => ({
    refs: git(repository, ['for-each-ref']),
    status: git(repository, ['status', '--porcelain']),
    files: world.listing(root).filter((name) => !join(root, name).startsWith(home)),
    requests,
  });
  const before = snapshot();
  assert.equal(before.status, '');
  assert.doesNotMatch(before.refs, /refs\/temrax\//u);

  assert.equal(await run(args, host), EXIT.refused);
  assert.equal(lines.length, 1);
  const refused = JSON.parse(lines[0]!);
  assert.equal(refused.command, 'review');
  assert.equal(refused.refusal, 'vcs_refused');
  assert.match(refused.message, /local.*bare.*--vcs github.*--gh/u);
  for (const input of [repository, NAME]) assert.ok(!refused.message.includes(input));
  assert.equal(connections, 0);
  assert.deepEqual(snapshot(), before);

  assert.equal(
    await run([...args, '--vcs', 'github', '--gh', gh], host),
    EXIT.passed,
    lines.at(-1),
  );
  assert.equal(lines.length, 2);
  const status = JSON.parse(lines[1]!);
  assert.deepEqual(
    [status.subcommand, status.role, status.pullRequest, status.base, status.head],
    ['status', 'code-review', PULL, base, candidate],
  );
  assert.deepEqual(status.records, []);
  assert.deepEqual([status.plan.status, status.plan.round], ['review', 1]);
  assert.equal(connections, 1);
  assert.equal(github.calls.length, 1);
  assert.match(github.calls[0]!.query, /^\s*query\b/u);
  assert.deepEqual(snapshot(), before);
});

test('review on GitHub: --gh goes with --vcs github only, and GitHub needs it', async (t) => {
  const p = onPlatform(t);
  const without = p.args('status').filter((_, index, all) => all[index - 1] !== '--gh');
  assert.equal(
    await run(
      without.filter((word) => word !== '--gh'),
      p.host,
    ),
    EXIT.refused,
  );
  assert.equal(p.last().refusal, 'missing_option');
  const local = p.args('status');
  local.splice(local.indexOf('--vcs'), 2, '--vcs', 'local');
  assert.equal(await run(local, p.host), EXIT.refused);
  assert.equal(p.last().refusal, 'invalid_option');
  const other = p.args('status');
  other.splice(other.indexOf('--vcs'), 2, '--vcs', 'gitlab');
  assert.equal(await run(other, p.host), EXIT.refused);
  assert.equal(p.last().refusal, 'invalid_option');
});

// Profile selection oracle. The expected profiles, calls and verdicts below are a
// decision table written independently of assignment, routing and record validity.
function selection(t: TestContext, order = ['sol', 'low', 'high', 'claude-author']) {
  const names = ['low', 'high'].map((effort) => ({
    id: effort,
    effort,
    model: 'gemini-4-neon',
    provider: 'google',
    family: 'gemini',
  }));
  const config = {
    ...CONFIG,
    models: [...CONFIG.models, ...names, { ...names[0]!, id: 'outside', effort: 'medium' }],
    router: { ...CONFIG.router, assignments: [{ role: 'code-review', profiles: order }] },
    credentials: {
      names: [...CONFIG.credentials.names, { provider: 'google', name: 'TEMRAX_TEST_GOOGLE' }],
    },
    security: {
      providerData: [...RELEASE, { ...RELEASE[0]!, provider: 'google', exclude: ['unused/**'] }],
    },
  };
  const p = onPlatform(t, config);
  const prompts: string[] = [];
  const calls: string[] = [];
  const unavailable = new Set<string>();
  const host: Host = {
    ...p.host,
    environment: { ...p.host.environment, TEMRAX_TEST_GOOGLE: 'invented-for-a-stub' },
    transport: async (url, init) => {
      if (!url.startsWith('https://generativelanguage.googleapis.com/')) {
        calls.push('other');
        return p.host.transport(url, init);
      }
      const body = JSON.parse(String(init.body));
      const count = url.endsWith(':countTokens');
      const request = count ? body.generateContentRequest : body;
      const level = request.generationConfig.thinkingConfig.thinkingLevel;
      calls.push((count ? 'count ' : 'review ') + level);
      if (count) return Response.json({ totalTokens: 80 });
      prompts.push(request.contents[0].parts[0].text);
      if (unavailable.has(level))
        return Response.json({ error: { status: 'UNAVAILABLE' } }, { status: 503 });
      return Response.json({
        modelVersion: 'gemini-4-neon',
        usageMetadata: {
          promptTokenCount: 80,
          cachedContentTokenCount: 10,
          candidatesTokenCount: 5,
          totalTokenCount: 85,
        },
        candidates: [
          { finishReason: 'STOP', content: { role: 'model', parts: [{ text: ANSWER }] } },
        ],
      });
    },
  };
  let n = 0;
  const check = (
    sub: 'run' | 'status',
    profile?: string,
    entries?: readonly unknown[],
    candidate = p.head,
  ) => {
    const args = p.args(sub, profile === undefined ? [] : ['--profile', profile]);
    if (entries) {
      const file = p.world.file(
        'selection-' + ++n + '.json',
        JSON.stringify({ candidate, entries }),
      );
      if (sub === 'status') args.push('--authors', file);
      else args[args.indexOf('--authors') + 1] = file;
    }
    return run(args, host);
  };
  return { p, config, calls, unavailable, check, prompts };
}

const author = { kind: 'author', family: 'claude', model: MODEL };
const writer = { kind: 'writer', family: 'gpt', model: API_MODEL };

test('selection oracle: the base supplies the role list and the chosen provider supplies the release', async (t) => {
  const { p, config, calls, check } = selection(t);
  const candidate = {
    ...config,
    router: { ...config.router, assignments: [{ role: 'code-review', profiles: ['outside'] }] },
  };
  p.head = p.commitOn(p.head, { 'temrax.config.json': JSON.stringify(candidate) });
  assert.equal(await check('run', 'outside'), EXIT.refused);
  assert.equal(p.last().refusal, 'profile_not_eligible');
  assert.deepEqual(calls, []);
  // The first eligible provider has a different release from the selected one.
  assert.equal(await check('run', 'high'), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual(calls, ['count HIGH', 'review HIGH']);
  assert.equal((await p.validity(p.verdicts()[0]!)).status, 'effective');
});

test('selection oracle: only a listed, independent profile at the base can run', async (t) => {
  const { p, calls, check } = selection(t);
  for (const id of ['missing', 'outside', 'claude-author', 'sol']) {
    for (const sub of ['status', 'run'] as const) {
      assert.equal(await check(sub, id, [author, writer]), EXIT.refused, JSON.stringify(p.last()));
      assert.equal(p.last().refusal, 'profile_not_eligible');
    }
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(p.verdicts(), []);
  assert.equal(await check('status', 'high', [author, writer]), EXIT.passed);
  assert.equal(p.last().plan.status, 'review');
  assert.deepEqual(calls, []);
  assert.equal(await check('run', 'high', [author, writer]), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual(calls, ['count HIGH', 'review HIGH']);
  const [record] = p.verdicts();
  assert.equal(record?.profile.requested, 'high');
  assert.equal(record?.profile.used.id, 'high');
  assert.deepEqual(record?.profile.switches, []);
  assert.equal((await p.validity(record!)).status, 'effective');
});

test('selection oracle: a current record answers only for its actual profile and author set', async (t) => {
  const { p, calls, check } = selection(t);
  assert.equal(await check('run', 'high', [author, writer]), EXIT.passed, JSON.stringify(p.last()));
  const before = p.verdicts();
  for (const [id, entries, expected] of [
    ['high', [writer, author, writer], 'current'],
    [undefined, [writer, author], 'current'],
    ['low', [author, writer], 'record_mismatch'],
    ['high', [author], 'record_mismatch'],
    [undefined, [author], 'record_mismatch'],
    ['high', [author, { ...writer, kind: 'co-author' }], 'record_mismatch'],
    ['high', [author, { ...writer, model: 'a-different-model' }], 'record_mismatch'],
    ['high', [author, { ...writer, family: 'gemini' }], 'record_mismatch'],
  ] as const) {
    for (const sub of ['status', 'run'] as const) {
      const exit = await check(sub, id, entries);
      const line = p.last();
      if (expected === 'current') {
        assert.equal(exit, EXIT.passed, JSON.stringify(line));
        assert.equal(sub === 'status' ? line.plan.status : line.status, 'current');
      } else {
        assert.equal(exit, EXIT.refused, JSON.stringify(line));
        assert.equal(line.refusal, expected);
        assert.equal(line.plan, undefined);
      }
    }
  }
  assert.equal(await check('status', 'low'), EXIT.refused);
  assert.equal(p.last().refusal, 'record_mismatch');
  assert.equal(await check('status'), EXIT.passed);
  assert.equal(p.last().plan.status, 'current');
  for (const sub of ['status', 'run'] as const) {
    assert.equal(await check(sub, 'high', [author, writer], p.tip), EXIT.refused);
    assert.equal(p.last().refusal, 'record_mismatch');
  }
  assert.deepEqual(calls, ['count HIGH', 'review HIGH']);
  assert.deepEqual(p.verdicts(), before);
});

test('selection oracle: explicit selection has no fallback, default selection retains it', async (t) => {
  const { p, calls, check, unavailable } = selection(t, ['low', 'high']);
  unavailable.add('LOW');
  assert.equal(await check('run', 'low'), EXIT.jobBlocked, JSON.stringify(p.last()));
  assert.equal(p.last().cause, 'unavailable');
  assert.deepEqual(calls, ['count LOW', 'review LOW']);
  assert.deepEqual(p.verdicts(), []);
  calls.length = 0;
  assert.equal(await check('run'), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual(calls, ['count LOW', 'review LOW', 'count HIGH', 'review HIGH']);
  const [v] = p.verdicts();
  assert.equal(v?.profile.requested, 'low');
  assert.equal(v?.profile.used.id, 'high');
  calls.length = 0;
  for (const sub of ['status', 'run'] as const) {
    assert.equal(await check(sub, 'low'), EXIT.refused);
    assert.equal(p.last().refusal, 'record_mismatch');
    assert.equal(await check(sub, 'high'), EXIT.passed);
  }
  assert.deepEqual(calls, []);
});

test('selection oracle: no eligible profile and a later head are distinct decisions', async (t) => {
  const { p, calls, check } = selection(t, ['low', 'high']);
  const own = [{ kind: 'author', family: 'gemini', model: 'gemini-4-neon' }];
  assert.equal(await check('run', 'high', own), EXIT.refused);
  assert.equal(p.last().refusal, 'profile_not_eligible');
  assert.deepEqual(calls, []);
  assert.equal(await check('run', 'high'), EXIT.passed);
  p.head = p.commitOn(p.head, { 'example.ts': 'export const changed = true;\n' });
  assert.equal(
    await check('status', 'low', [author, writer]),
    EXIT.passed,
    JSON.stringify(p.last()),
  );
  assert.equal(p.last().plan.round, 2);
  assert.equal(await check('run', 'low', [author, writer]), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual(calls, ['count HIGH', 'review HIGH', 'count LOW', 'review LOW']);
  assert.equal(p.verdicts().length, 2);
});

test('a refresh sends only visible PR paths and assigns QA only to authored changes', async (t) => {
  // The first reviewer can read both authored files. The refresh uses the same role
  // with a narrower release. Only the unrelated base file belongs in the short delta.
  const { p, config, check, prompts } = selection(t);
  const base = {
    ...config,
    schemaVersion: 8,
    review: { ...config.review, rounds: 1, shortCheck: true },
    qa: {
      required: [
        { role: 'qa-authored', paths: ['example.ts'] },
        { role: 'qa-base', paths: ['other.ts'] },
      ],
    },
  };
  p.tip = p.commitOn(p.tip, {
    'temrax.config.json': JSON.stringify(base),
    'other.ts': 'export const other = 1;\n',
  });
  p.head = p.commitOn(p.tip, {
    'example.ts': 'export const example = 2;\n',
    'unused/private.ts': 'export const hidden = 2;\n',
  });
  assert.equal(await check('run', 'sol'), EXIT.passed, JSON.stringify(p.last()));
  p.tip = p.commitOn(p.tip, { 'other.ts': 'export const other = 2;\n' });
  assert.equal(await check('run', 'high'), EXIT.passed, JSON.stringify(p.last()));
  assert.equal(prompts.length, 1);
  const [brief] = prompts;
  assert.ok(brief);
  assert.match(brief, /The head is unchanged\./u);
  assert.match(brief, /Other differences are changes on the base branch\./u);
  assert.deepEqual(
    brief.split('PR paths in this view (JSON)\n')[1]?.split('\n')[0],
    '["example.ts"]',
  );
  assert.ok(!brief.includes('unused/private.ts'));
  assert.ok(brief.includes('Delta paths:\n- other.ts\n'));
  assert.ok(brief.includes('QA plan for qa-authored (evidence only)'));
  assert.equal(brief.split('No current QA plan.').length - 1, 1);
  assert.ok(!brief.includes('qa-base'));
});
