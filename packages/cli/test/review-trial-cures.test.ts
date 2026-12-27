// V1.63 trial QA plan test additions (Group 2 exact-form rows and Group 3 representative
// real-command tests). Every credential, repository, and session is invented; no real network
// or vendor key is used.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mock, test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { recordDisclosures } from '@temrax/review';
import { nativeExecution } from '@temrax/supervisor/execution';
import { readProfiles } from '../../router/src/view/read-profile.ts';
import { report, type AttemptReport, type ProviderAdapter } from '../../router/src/types.ts';
import { neon as GEMINI_MODEL, reply as geminiReply } from '../../router/test/support/google.ts';
import { json, message, reasoning, response } from '../../router/test/support/openai.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { run } from '../src/cli.ts';
import { clientPlaces } from '../src/clients.ts';
import { deliverProject } from '../src/deliver.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { probeAdapter, probeFolders } from '../src/probe.ts';
import {
  builderDigest,
  qualificationBuilder,
  qualificationKey,
  qualifiedProbe,
  readQualification,
  writeQualification,
  type JobProbeEntry,
  type QualificationParts,
} from '../src/qualification.ts';
import { reviewCommand } from '../src/review.ts';
import { example, makeProject } from './support/agents-world.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { setup as deliverySetup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { setup as qaSetup } from './support/qa-world.ts';
import {
  answersOf,
  inventedGh,
  ORDER,
  recordPath,
  REVIEWED,
  reviewCheckout,
  write,
} from './support/review-checkout.ts';
import { API_MODEL, CONFIG, NAME, OPENAI_KEY, PULL } from './support/review-platform.ts';
import { claudeStub } from './support/stub-cli.ts';
import { gitPath, KEY_NAME, MODEL } from './support/world.ts';

const APPROVE = 'FINDING: none\nVERDICT: APPROVE';
const FINDING = 'FINDING: major | example.ts:1 | the value is wrong\nVERDICT: REQUEST_CHANGES';
const GOOGLE_KEY = 'TEMRAX_EXAMPLE_GOOGLE_KEY';

const NEON = {
  id: 'neon',
  provider: 'google',
  family: 'gemini',
  model: GEMINI_MODEL,
  effort: 'high',
};

const THREE_FAMILY_CONFIG = {
  ...REVIEWED,
  models: [...REVIEWED.models, NEON],
  credentials: {
    names: [...REVIEWED.credentials.names, { provider: 'google', name: GOOGLE_KEY }],
  },
  security: {
    providerData: [
      ...REVIEWED.security.providerData,
      { ...REVIEWED.security.providerData[0], provider: 'google' },
    ],
  },
};

function withGoogleApi(
  host: Host,
  answer = APPROVE,
): { readonly host: Host; readonly calls: () => number } {
  let googleCalls = 0;
  const baseTransport = host.transport!;
  const wrapped: Host = {
    ...host,
    environment: { ...host.environment, [GOOGLE_KEY]: 'invented-google-value-never-real' },
    transport: async (url, init) => {
      if (url.includes('generativelanguage.googleapis.com')) {
        if (url.endsWith(':countTokens')) return Response.json({ totalTokens: 100 });
        googleCalls++;
        return Response.json(geminiReply([{ text: answer }], 'STOP', undefined, GEMINI_MODEL));
      }
      return baseTransport(url, init);
    },
  };
  return { host: wrapped, calls: () => googleCalls };
}

// --- Group 2: exact-form tests for money, keys, authorship, and "no call before a refusal" ---

test('A5-3: short-form review run uses Google API under api-first with zero CLI clients', async (t) => {
  const c = reviewCheckout(t, {
    ...THREE_FAMILY_CONFIG,
    router: {
      ...THREE_FAMILY_CONFIG.router,
      route: 'api-first',
      assignments: [{ role: 'code-review', profiles: ['neon'] }],
    },
  });
  const writer = c.session('claude-code', MODEL);
  const google = withGoogleApi(c.as(writer));
  const exit = await run(['review', 'run'], google.host);
  const line = c.last();
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(google.calls(), 1);
  assert.equal(c.verdicts().length, 1);
  assert.equal(c.verdicts()[0]!.profile.used.model, GEMINI_MODEL);
});

test('A6-1: short-form review keeps private state permissions, clean checkout, and verdict ref outside checkout', async (t) => {
  const c = reviewCheckout(t);
  const writer = c.session('claude-code', MODEL);
  c.api.answer = APPROVE;
  const before = c.files();
  const { exit, line } = await c.review(writer);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(c.local('status', '--porcelain'), '');
  assert.deepEqual(c.files(), before);
  assert.ok(c.local('for-each-ref', 'refs/temrax/verdicts').length > 0);
  const kept = placesOf(c.world.home).routerResults;
  const jobs = readdirSync(kept);
  assert.equal(jobs.length, 1);
  const jobDir = join(kept, jobs[0]!);
  if (process.platform !== 'win32') {
    assert.equal(statSync(jobDir).mode & 0o777, 0o700);
    for (const name of ['job-record.json', 'project.json', 'result.json'])
      assert.equal(statSync(join(jobDir, name)).mode & 0o777, 0o600, name);
  }
});

test(
  'A6-1: probe-failure block leaves checkout untouched and writes no verdict',
  compiledToyOptions(),
  async (t) => {
    const blocked = reviewCheckout(t, {
      ...REVIEWED,
      router: {
        ...REVIEWED.router,
        route: 'subscription-only',
        assignments: [{ role: 'code-review', profiles: ['claude-author'] }],
      },
    });
    const codexWriter = blocked.session('codex', API_MODEL);
    const stub = claudeStub(join(blocked.world.root, 'claude-a6'), {
      billing: 'subscription',
      answer: APPROVE,
      leaky: true,
    });
    Object.assign(blocked.host, { execution: (slot: string) => nativeExecution(slot) });
    const blockedFiles = blocked.files();
    const res = await blocked.review(codexWriter, 'run', '--claude', stub.executable);
    assert.equal(res.exit, EXIT.jobBlocked, JSON.stringify(res.line));
    assert.equal(res.line.cause, 'probe_failed');
    assert.equal(blocked.local('status', '--porcelain'), '');
    assert.deepEqual(blocked.files(), blockedFiles);
    assert.deepEqual(blocked.verdicts(), []);
  },
);

test('B1-1: short-form CLI review run discovers all five author sources S1 through S5', async (t) => {
  // S5 alone (calling session, no mark exists yet).
  {
    const c = reviewCheckout(t);
    const claude = c.session('claude-code', MODEL);
    c.api.answer = APPROVE;
    const { exit, line } = await c.review(claude);
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.deepEqual(line.authors, {
      from: 'sessions',
      entries: [{ kind: 'author', family: 'claude', model: MODEL }],
    });
  }

  // S1 (branch commit mark in another worktree) + S2 (PR-numbered mark from main).
  {
    const c = reviewCheckout(t, {
      ...THREE_FAMILY_CONFIG,
      router: {
        ...THREE_FAMILY_CONFIG.router,
        assignments: [{ role: 'code-review', profiles: ['sol'] }],
      },
    });
    const claude = c.session('claude-code', MODEL);
    const agy = c.session('antigravity', GEMINI_MODEL);
    const linked = join(c.world.root, 'wt-s1');
    c.local('worktree', 'add', '-q', '--detach', linked, 'feature');
    await c.mark(agy, { folder: linked });
    c.local('checkout', '-q', 'main');
    const codex = c.session('codex', API_MODEL);
    await c.mark(codex, { pullRequest: PULL });
    c.local('checkout', '-q', 'feature');
    const res = await c.review(claude);
    assert.equal(res.exit, EXIT.refused, JSON.stringify(res.line));
    assert.equal(res.line.reason.code, 'no_eligible_profile');
    assert.equal(c.api.calls, 0);
    assert.deepEqual(
      res.line.authors.entries.map((entry: { family: string }) => entry.family).sort(),
      ['claude', 'gemini', 'gpt'],
    );
  }

  // S3 (amended commit via reflog).
  {
    const c = reviewCheckout(t);
    const claude = c.session('claude-code', MODEL);
    const codex = c.session('codex', API_MODEL);
    const linked = join(c.world.root, 'wt-s3');
    c.local('worktree', 'add', '-q', '--detach', linked, 'HEAD');
    await c.mark(codex, { folder: linked });
    c.local('commit', '-q', '--amend', '-m', 'Amended tip');
    c.row.head = c.local('rev-parse', 'HEAD');
    const res = await c.review(claude);
    assert.equal(res.exit, EXIT.refused, JSON.stringify(res.line));
    assert.equal(res.line.reason.code, 'no_eligible_profile');
    assert.equal(c.api.calls, 0);
    assert.deepEqual(
      res.line.authors.entries.map((entry: { family: string }) => entry.family).sort(),
      ['claude', 'gpt'],
    );
  }

  // S4 (worktree mark placed before the first commit of the branch).
  {
    const c = reviewCheckout(t);
    const claude = c.session('claude-code', MODEL);
    const codex = c.session('codex', API_MODEL);
    c.local('checkout', '-q', 'main');
    c.local('branch', '-q', '-D', 'feature');
    c.local('checkout', '-q', '-b', 'feature');
    await c.mark(codex, { at: new Date(Date.now() + 1000) });
    c.row.head = c.commit({ 'example.ts': 'export const example = 11;\n' });
    const res = await c.review(claude);
    assert.equal(res.exit, EXIT.refused, JSON.stringify(res.line));
    assert.equal(res.line.reason.code, 'no_eligible_profile');
    assert.equal(c.api.calls, 0);
    assert.deepEqual(
      res.line.authors.entries.map((entry: { family: string }) => entry.family).sort(),
      ['claude', 'gpt'],
    );
  }
});

test('B1-2: short-form CLI review run ignores PULL+1, other branch, landed main, and other-repo marks', async (t) => {
  const c = reviewCheckout(t);
  const claude = c.session('claude-code', MODEL);
  const codex = c.session('codex', API_MODEL);
  // (a) Other branch commit.
  c.local('checkout', '-q', '-b', 'other-branch', 'main');
  c.commit({ 'other.ts': 'export const other = 1;\n' });
  await c.mark(codex);
  // (b) Landed commit on main + explicit PULL + 1 mark on main (outside feature's pre-commit base).
  c.local('checkout', '-q', 'main');
  c.row.base = c.commit({ 'landed.ts': 'export const landed = 1;\n' });
  await c.mark(codex, { pullRequest: PULL + 1 });
  await c.mark(codex);
  // (d) Same pull number in another repository.
  const elsewhere = join(c.world.root, 'elsewhere-repo');
  mkdirSync(elsewhere);
  for (const args of [
    ['init', '-q'],
    ['remote', 'add', 'origin', 'https://github.com/example-org/another.git'],
    [
      '-c',
      'user.name=Example',
      '-c',
      'user.email=author@example.invalid',
      'commit',
      '-qm',
      'x',
      '--allow-empty',
    ],
  ])
    c.local('-C', elsewhere, ...args);
  await c.mark(codex, { folder: elsewhere, pullRequest: PULL });

  c.local('checkout', '-q', 'feature');
  c.local('merge', '-q', '-m', 'Merge main', 'main');
  c.row.head = c.local('rev-parse', 'HEAD');
  c.api.answer = APPROVE;
  const { exit, line } = await c.review(claude);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.deepEqual(line.authors, {
    from: 'sessions',
    entries: [{ kind: 'author', family: 'claude', model: MODEL }],
  });
});

test('B2-1: a single session with two model families blocks both families through short-form review run', async (t) => {
  const c = reviewCheckout(t);
  const mixed = c.session('claude-code', MODEL, API_MODEL);
  const { exit, line } = await c.review(mixed);
  assert.equal(exit, EXIT.refused, JSON.stringify(line));
  assert.equal(line.reason.code, 'no_eligible_profile');
  assert.equal(c.api.calls, 0);
  assert.deepEqual(line.authors.entries.map((entry: { family: string }) => entry.family).sort(), [
    'claude',
    'gpt',
  ]);
});

test('B5-1: repeated --author flags on a 3-family config select the third family and store both in the verdict', async (t) => {
  const c = reviewCheckout(t, {
    ...THREE_FAMILY_CONFIG,
    router: {
      ...THREE_FAMILY_CONFIG.router,
      assignments: [{ role: 'code-review', profiles: ['claude-author', 'neon', 'sol'] }],
    },
  });
  c.api.answer = APPROVE;
  const { exit, line } = await c.review(null, 'run', '--author', 'claude', '--author', 'gemini');
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line.authors.from, 'option');
  const [verdict] = c.verdicts();
  assert.equal(verdict!.profile.used.family, 'gpt');
  assert.deepEqual(verdict!.binding.authors.map(({ family }) => family).sort(), [
    'claude',
    'gemini',
  ]);
});

test('B5-2: single-family disclosure and review.writtenBy CLI enforcement make zero calls on refusal', async (t) => {
  // single-family mode: bare family and same model refuse with 0 API calls; other model passes with disclosure.
  const singleConfig = {
    ...REVIEWED,
    review: { ...REVIEWED.review, familyMode: 'single-family' as const },
  };
  const single = reviewCheckout(t, singleConfig);
  const bare = await single.review(null, 'run', '--author', 'gpt');
  assert.deepEqual([bare.exit, bare.line.refusal], [EXIT.refused, 'author_model_missing']);
  const same = await single.review(null, 'run', '--author', `gpt:${API_MODEL}`);
  assert.deepEqual([same.exit, same.line.reason.code], [EXIT.refused, 'no_eligible_profile']);
  assert.equal(single.api.calls, 0);
  single.api.answer = APPROVE;
  const other = await single.review(null, 'run', '--author', 'gpt:gpt-6.3-astra');
  assert.equal(other.exit, EXIT.passed, JSON.stringify(other.line));
  const [verdict] = single.verdicts();
  assert.equal(verdict!.familyMode, 'single-family');
  assert.ok(
    recordDisclosures(verdict!, { counts: true }, 'other-family').includes('same-family-review'),
  );

  // review.writtenBy through CLI: bare family refused with 0 API calls, family:model succeeds.
  const own = reviewCheckout(t, {
    ...REVIEWED,
    schemaVersion: 10,
    review: {
      ...REVIEWED.review,
      writtenBy: [{ role: 'code-review', model: MODEL, profiles: ['sol'] }],
    },
  });
  const missingModel = await own.review(null, 'run', '--author', 'claude');
  assert.deepEqual(
    [missingModel.exit, missingModel.line.refusal],
    [EXIT.refused, 'author_model_missing'],
  );
  assert.equal(own.api.calls, 0);
  own.api.answer = APPROVE;
  const named = await own.review(null, 'run', '--author', `claude:${MODEL}`);
  assert.equal(named.exit, EXIT.passed, JSON.stringify(named.line));
  assert.equal(own.api.requests, 1);
});

test('B5-3: CLI --author rejects unknown family, unknown model, and mismatched pair without echoing input', async (t) => {
  const c = reviewCheckout(t);
  const secret = ['walrus', 'B53', 'secret', '9182'].join('-');
  for (const [label, value, hidden] of [
    ['unknown family', secret, secret],
    ['unknown model', `claude:${secret}`, secret],
    ['mismatched pair', `gpt:${MODEL}`, MODEL],
  ] as const) {
    const startLines = c.world.lines.length;
    const { exit, line } = await c.review(null, 'run', '--author', value);
    assert.deepEqual([exit, line.refusal], [EXIT.refused, 'author_unknown'], label);
    const emitted = c.world.lines.slice(startLines).join('\n');
    assert.ok(!emitted.includes(hidden), `${label} must not echo ${hidden}`);
  }
  assert.equal(c.api.calls, 0);
  c.api.answer = APPROVE;
  const paired = await c.review(null, 'run', '--author', `claude:${MODEL}`);
  assert.equal(paired.exit, EXIT.passed, JSON.stringify(paired.line));
});

test('B7-1: 3-family round 2 approves with the third family and stores both round-1 and round-2 authors', async (t) => {
  const c = reviewCheckout(t, {
    ...THREE_FAMILY_CONFIG,
    router: {
      ...THREE_FAMILY_CONFIG.router,
      assignments: [{ role: 'code-review', profiles: ['sol'] }],
    },
  });
  c.api.answer = FINDING;
  const first = await c.review(null, 'run', '--author', 'claude');
  assert.equal(first.exit, EXIT.domainBlocked, JSON.stringify(first.line));

  c.push({ 'example.ts': 'export const example = 99;\n' });
  c.api.answer = APPROVE;
  const second = await c.review(null, 'run', '--author', 'gemini');
  assert.equal(second.exit, EXIT.passed, JSON.stringify(second.line));
  const round2 = c.verdicts().find((record) => record.binding.assignment.round === 2);
  assert.ok(round2);
  assert.deepEqual(round2.binding.authors.map(({ family }) => family).sort(), ['claude', 'gemini']);
});

test('B7-2: post-verdict architect and non-colliding third family keep current; colliding plus unreadable refuses both run and status', async (t) => {
  const c = reviewCheckout(t, THREE_FAMILY_CONFIG);
  const claude = c.session('claude-code', MODEL);
  c.api.answer = APPROVE;
  const first = await c.review(claude);
  assert.equal(first.exit, EXIT.passed, JSON.stringify(first.line));
  const requests = c.api.requests;

  // Post-verdict architect mark and non-colliding third-family (gemini) mark keep verdict current.
  await c.mark(c.session('codex', API_MODEL), { role: 'architect' });
  await c.mark(c.session('antigravity', GEMINI_MODEL));
  for (const subcommand of ['run', 'status'] as const) {
    const res = await c.review(claude, subcommand);
    assert.equal(res.exit, EXIT.passed, `${subcommand}: ${JSON.stringify(res.line)}`);
    assert.equal(subcommand === 'run' ? res.line.status : res.line.plan.status, 'current');
  }
  assert.equal(c.api.requests, requests);

  // Colliding reviewer family (gpt) plus unreadable third session refuses both run and status.
  await c.mark(c.session('codex', API_MODEL));
  await c.mark(c.session('antigravity'));
  for (const subcommand of ['run', 'status'] as const) {
    const res = await c.review(claude, subcommand);
    assert.deepEqual(
      [res.exit, res.line.refusal],
      [EXIT.refused, 'profile_not_eligible'],
      subcommand,
    );
  }
  assert.equal(c.api.requests, requests);
});

test('G1-1: foreign-host checkout refuses qa, deliver, review run, and review status with zero API calls and unchanged files', async (t) => {
  const c = reviewCheckout(t);
  c.commit({ 'package.json': '{"scripts":{"test":"node --test"}}' });
  const account = ['toy-user', 'toy-word'].join(':');
  c.local(
    'remote',
    'set-url',
    'origin',
    `https://${account}@git.example.invalid/example-org/example-repo.git`,
  );
  const files = c.files();
  for (const argv of [['qa'], ['deliver'], ['review', 'run'], ['review', 'status']]) {
    assert.equal(await run(argv, c.host), EXIT.refused, argv.join(' '));
    assert.equal(c.last().refusal, 'checkout_refused', argv.join(' '));
  }
  assert.equal(c.github.calls, 0);
  assert.equal(c.api.calls, 0);
  assert.deepEqual(c.files(), files);
});

test(
  'H5-1: suggesting an alternative vendor profile after V1 probe failure makes zero calls to V2',
  compiledToyOptions(),
  async (t) => {
    const c = reviewCheckout(t, {
      ...THREE_FAMILY_CONFIG,
      router: {
        ...THREE_FAMILY_CONFIG.router,
        route: 'api-first',
        assignments: [{ role: 'code-review', profiles: ['claude-author', 'sol'] }],
      },
    });
    const writer = c.session('antigravity', GEMINI_MODEL);
    const stub = claudeStub(join(c.world.root, 'claude-h5'), {
      billing: 'api',
      answer: APPROVE,
      leaky: true,
    });
    Object.assign(c.host, {
      environment: { ...c.host.environment, [KEY_NAME]: 'invented-anthropic-value-never-real' },
      execution: (slot: string) => nativeExecution(slot),
    });
    const { exit, line } = await c.review(writer, 'run', '--claude', stub.executable);
    assert.equal(exit, EXIT.jobBlocked, JSON.stringify(line));
    assert.equal(line.cause, 'probe_failed');
    assert.match(line.hint, /^Run temrax review run --profile sol:/u);
    assert.equal(c.api.calls, 0);
  },
);

// --- Group 3: representative real-command tests per group (A, C, D, E, G, H) ---

test('Group A (A1-2, A3-1, A3-3, A7-1): paired valid PR check, multi-role status, and empty required status', async (t) => {
  // A1-2: pull_refused paired with restored valid PR status.
  const c = reviewCheckout(t, {
    ...CONFIG,
    router: {
      ...CONFIG.router,
      assignments: [
        { role: 'a-second', profiles: ['sol'] },
        { role: 'code-review', profiles: ['sol'] },
      ],
    },
    review: {
      familyPolicy: [
        { role: 'a-second', policy: 'other-family' },
        { role: 'code-review', policy: 'other-family' },
      ],
      rounds: 2,
      required: [
        { role: 'a-second', paths: ['example.ts'] },
        { role: 'code-review', paths: 'repository' },
      ],
    },
  });
  const writer = c.session('claude-code', MODEL);
  c.github.rows = [];
  assert.equal((await c.review(writer, 'status')).line.refusal, 'pull_refused');
  c.github.rows = [c.row];
  const valid = await c.review(writer, 'status');
  assert.deepEqual([valid.exit, valid.line.plan.status], [EXIT.passed, 'review']);

  // A7-1 state (b): role 1 passed, role 2 missing -> plain `review status` reports role 2.
  c.api.answer = APPROVE;
  assert.equal((await c.review(writer)).exit, EXIT.passed);
  const mid = await c.review(writer, 'status');
  assert.deepEqual(
    [mid.exit, mid.line.role, mid.line.plan.status],
    [EXIT.passed, 'code-review', 'review'],
  );

  // A3-1: both roles passed -> `review status` asserts exit 0 and plan.status === 'current'.
  assert.equal((await c.review(writer)).exit, EXIT.passed);
  const done = await c.review(writer, 'status');
  assert.deepEqual([done.exit, done.line.plan.status], [EXIT.passed, 'current']);
  assert.match(done.line.hint, /Run temrax deliver/u);

  // A3-3: empty review.required through `review status`.
  const none = reviewCheckout(t, CONFIG);
  const emptyStatus = await none.review(null, 'status');
  assert.deepEqual(
    [emptyStatus.exit, emptyStatus.line.refusal],
    [EXIT.refused, 'review_unconfigured'],
  );
});

test(
  'Group C (C1-2): short-form review run invokes the explicit client executable option',
  compiledToyOptions(),
  async (t) => {
    const c = reviewCheckout(t, {
      ...REVIEWED,
      router: {
        ...REVIEWED.router,
        route: 'subscription-only',
        assignments: [{ role: 'code-review', profiles: ['claude-author'] }],
      },
    });
    const writer = c.session('codex', API_MODEL);
    const stub = claudeStub(join(c.world.root, 'claude-c1'), {
      billing: 'subscription',
      answer: APPROVE,
    });
    Object.assign(c.host, {
      environment: { ...c.host.environment, [KEY_NAME]: 'invented-anthropic-value-never-real' },
      execution: (slot: string) => nativeExecution(slot),
    });
    const { exit, line } = await c.review(writer, 'run', '--claude', stub.executable);
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.ok(stub.calls().length >= 2);
    assert.equal(c.verdicts().length, 1);
  },
);

test(
  'Group D (D1-1, D2-1): deliver names review on stale review, qa prompt forbids editing PR text',
  compiledToyOptions(),
  async (t) => {
    // D1-1: review record_stale through real deliverProject.
    const w = await deliverySetup(t, 'pass', false, {
      configText: JSON.stringify({
        ...REVIEWED,
        schemaVersion: 7,
        operation: { mode: 'single-user' },
        evidence: { verify: { effectLevel: 'required' } },
        mergeGovernance: {
          gate: { effectLevel: 'required' },
          verdict: { effectLevel: 'required' },
        },
      }),
      files: {
        ...VERIFIED_PROJECT,
        'test/a.test.mjs': "import test from 'node:test';\ntest('passes',()=>{});",
      },
    });
    const { work, world: outer } = { work: w.world.work, world: w.world.world };
    const session = { client: 'claude-code', id: '0e1d2c3b-4a59-4687-9a5b-6c7d8e9f0b2c' } as const;
    write(recordPath(outer.home, session), answersOf('claude-code', [MODEL]));
    const platformHost = (): Host => {
      const host = w.hostFor([w.row]);
      return {
        ...host,
        environment: {
          ...host.environment,
          [OPENAI_KEY]: 'invented-openai-value-never-real',
          CLAUDE_CODE_SESSION_ID: session.id,
        },
        github: (gh) => {
          const { run: runGh } = host.github!(gh);
          return {
            run: async (args, input, limit) =>
              args[3] === `repos/${NAME}/pulls/${PULL}`
                ? { exit: 0, stdout: Buffer.from(JSON.stringify(ORDER)) }
                : runGh(args, input, limit),
          };
        },
        transport: async (url, init) => {
          const { tools } = JSON.parse(String(init.body));
          return url.endsWith('/responses/input_tokens')
            ? json({ object: 'response.input_tokens', input_tokens: 1000 })
            : json(response(API_MODEL, [reasoning, message(APPROVE)], { tools, effort: 'high' }));
        },
      };
    };
    inventedGh(t);
    mock.method(process, 'cwd', () => work);
    t.after(() => mock.restoreAll());
    assert.equal(await reviewCommand(['run'], platformHost()), EXIT.passed);
    writeFileSync(join(work, 'src/a.ts'), 'export const a = 42;\n');
    git(work, ['commit', '-qam', 'Stale head']);
    w.row.head = git(work, ['rev-parse', 'HEAD']);
    const target = { ...w.target, head: w.row.head };
    const deliverExit = await deliverProject(platformHost(), target);
    const deliverLine = JSON.parse(outer.lines.at(-1)!);
    assert.equal(deliverExit, EXIT.domainBlocked);
    assert.equal(deliverLine.decision.reasons[0].code, 'record_stale');
    assert.match(deliverLine.hint, /Run temrax review run/u);

    // D2-1: QA prompt asserts clause (a) forbidding edits to PR title or body.
    const q = await qaSetup(t);
    const qaRes = await q.invoke('qa');
    assert.equal(qaRes.exit, EXIT.passed, JSON.stringify(qaRes.line));
    assert.match(
      q.calls()[0]!.input,
      /Never ask to change them after the plan, for example to add an ID, a note or evidence\./u,
    );
  },
);

test('Group E (E2-1, E4-1, E4-2): CLI option errors, missing review subcommand, and corrupt/missing config', async (t) => {
  const c = reviewCheckout(t);
  const secret = ['walrus', 'E21', 'secret', '7741'].join('-');
  for (const argv of [
    ['review', 'status', '--unknown_flag', secret],
    ['review', 'status', '--unknown-name', secret],
    ['review', 'status', '--', secret],
    ['review', 'status', '-k', secret],
    ['review', 'status', 'Token', secret],
  ]) {
    const start = c.world.lines.length;
    assert.equal(await run(argv, c.host), EXIT.refused, argv.join(' '));
    const text = c.world.lines.slice(start).join('\n');
    assert.equal(c.last().refusal, 'invalid_option', argv.join(' '));
    assert.ok(!text.includes(secret), `${argv.join(' ')} leaked secret`);
  }

  // E4-1: bare `temrax review`, `--bogus-opt`, and `start` name run/status/authorize without echoing bogus token.
  for (const argv of [['review'], ['review', '--bogus-opt'], ['review', 'start']]) {
    const start = c.world.lines.length;
    assert.equal(await run(argv, c.host), EXIT.refused, argv.join(' '));
    const line = c.last();
    assert.equal(line.refusal, 'invalid_option', argv.join(' '));
    for (const word of ['run', 'status', 'authorize']) assert.ok(line.message.includes(word));
    const text = c.world.lines.slice(start).join('\n');
    assert.ok(!text.includes('start') || line.message.includes('starts the review'));
    assert.ok(!text.includes('--bogus-opt'));
  }

  // E4-2: malformed JSON and missing temrax.config.json through `review status`.
  const bad = reviewCheckout(t);
  bad.local('checkout', '-q', 'main');
  writeFileSync(join(bad.work, 'temrax.config.json'), '{not-json');
  bad.local('add', 'temrax.config.json');
  bad.local('commit', '-qm', 'Malformed config');
  bad.row.base = bad.local('rev-parse', 'HEAD');
  bad.local('checkout', '-q', 'feature');
  assert.deepEqual(
    [(await bad.review(null, 'status')).exit, bad.last().refusal],
    [EXIT.refused, 'config_refused'],
  );

  bad.local('checkout', '-q', 'main');
  rmSync(join(bad.work, 'temrax.config.json'));
  bad.local('add', '-A');
  bad.local('commit', '-qm', 'Remove config');
  bad.row.base = bad.local('rev-parse', 'HEAD');
  bad.local('checkout', '-q', 'feature');
  assert.deepEqual(
    [(await bad.review(null, 'status')).exit, bad.last().refusal],
    [EXIT.refused, 'config_refused'],
  );
});

test('Group G (G2-1, G3-1): doctor host check and ssh-with-port, alias, local-path, multi-origin non-leak', async (t) => {
  const c = reviewCheckout(t);
  const gh = c.world.file('gh.exe', '');
  const doctorArgs = [
    'doctor',
    '--git',
    gitPath(),
    '--gh',
    gh,
    '--vcs',
    'github',
    '--repository-name',
    NAME,
  ];

  // G2-1 (a) + G3-1: foreign ssh:// with credentials and port refuses without leaking user, pass, port, or home.
  const cred = ['toy-user', 'toy-secret'].join(':');
  c.local(
    'remote',
    'set-url',
    'origin',
    `ssh://${cred}@git.example.invalid:2222/example-org/example-repo.git`,
  );
  const startDoc = c.world.lines.length;
  const docExit = await run(doctorArgs, c.host);
  assert.equal(docExit, EXIT.domainBlocked);
  const settings = c.last().checks.find(({ id }: { id: string }) => id === 'vcs.github.settings');
  assert.deepEqual([settings.status, settings.reason], ['blocked', 'host_unsupported']);
  assert.match(settings.detail.message, /git\.example\.invalid/u);
  const docText = c.world.lines.slice(startDoc).join('\n');
  for (const leaked of ['toy-user', 'toy-secret', '2222'])
    assert.ok(!docText.includes(leaked), `doctor leaked ${leaked}`);
  assert.ok(!settings.detail.message.includes(c.world.home), 'host check message leaked home');
  assert.equal(c.github.calls, 0);

  // G3-1: github.com-work alias, local path, and multi-origin keep general text without leaking home.
  for (const remote of ['github.com-work:example-org/example-repo.git', '../bare.git']) {
    c.local('remote', 'set-url', 'origin', remote);
    const res = await c.review(null, 'status');
    assert.deepEqual([res.exit, res.line.refusal], [EXIT.refused, 'checkout_refused'], remote);
    assert.match(res.line.message, /^The "origin" remote is not a GitHub repository\./u, remote);
    assert.ok(!res.line.message.includes(c.world.home));
  }
  c.local('remote', 'add', 'upstream', `https://github.com/${NAME}.git`);
  const multi = await c.review(null, 'status');
  assert.equal(multi.line.refusal, 'checkout_refused');
  assert.match(multi.line.message, /^The "origin" remote is not a GitHub repository\./u);

  // G2-1 (b) & (c): outside any repo and on github.com both proceed to GitHub (not host_unsupported).
  let ghChecks = 0;
  const doctorHost: Host = {
    ...c.host,
    github: () => ({
      run: async () => {
        ghChecks++;
        return { exit: 1, stdout: Buffer.from('') };
      },
    }),
  };
  const plainDir = mkdtempSync(join(tmpdir(), 'temrax-g2-plain-'));
  t.after(() => rmSync(plainDir, { recursive: true, force: true }));
  c.from(plainDir);
  await run(doctorArgs, doctorHost);
  const outsideSettings = c
    .last()
    .checks.find(({ id }: { id: string }) => id === 'vcs.github.settings');
  assert.equal(outsideSettings.reason, 'gh_sign_in_required');
  assert.ok(ghChecks > 0);

  c.from(c.work);
  c.local('remote', 'set-url', 'origin', `https://github.com/${NAME}.git`);
  const beforeGh = ghChecks;
  await run(doctorArgs, doctorHost);
  const ghSettings = c.last().checks.find(({ id }: { id: string }) => id === 'vcs.github.settings');
  assert.equal(ghSettings.reason, 'gh_sign_in_required');
  assert.ok(ghChecks > beforeGh);
});

test(
  'Group H (H1-1): non-breach format/answer probe failure through CLI review run does not blame breach',
  compiledToyOptions(),
  async (t) => {
    const c = reviewCheckout(t, {
      ...REVIEWED,
      router: {
        ...REVIEWED.router,
        route: 'subscription-only',
        assignments: [{ role: 'code-review', profiles: ['claude-author'] }],
      },
    });
    const writer = c.session('codex', API_MODEL);
    const stub = claudeStub(join(c.world.root, 'claude-h1'), {
      billing: 'subscription',
      answer: APPROVE,
      silent: true,
    });
    Object.assign(c.host, {
      environment: { ...c.host.environment, [KEY_NAME]: 'invented-anthropic-value-never-real' },
      execution: (slot: string) => nativeExecution(slot),
    });
    const h1 = await c.review(writer, 'run', '--claude', stub.executable);
    assert.deepEqual([h1.exit, h1.line.cause], [EXIT.jobBlocked, 'probe_failed']);
    assert.doesNotMatch(h1.line.message, /got through: it read a file/u);
  },
);

test('Group H (H2-1, H3-1, H3-2): agents --json, probeAdapter prompts, and pre-update builder re-probe', async (t) => {
  // H2-1: temrax agents --json for unchecked Codex, checked Codex, and Claude/Antigravity.
  const project = makeProject(t, example());
  const codexPlace = clientPlaces(project.host, 'codex').find((p) => p.startsWith(project.home))!;
  mkdirSync(dirname(codexPlace), { recursive: true });
  writeFileSync(codexPlace, '', { mode: 0o755 });
  const unchecked = JSON.parse((await project.show({}, '--json')).text);
  assert.deepEqual(
    [
      unchecked.inEffect.matrix.agents[0].access.ready,
      unchecked.inEffect.matrix.agents[0].access.check,
    ],
    [null, 'not_yet'],
  );
  const parts: QualificationParts = {
    client: 'codex-cli',
    launcher: 'native',
    distribution: null,
    backend: 'mxc',
    version: 'codex-cli 0.1.0',
    installationSha256: 'a'.repeat(64),
    model: 'gpt-6.1-sol',
    effort: 'xhigh',
    builder: qualificationBuilder(),
  };
  await writeQualification(placesOf(project.home).qualifications, parts, Date.now());
  const checked = JSON.parse((await project.show({}, '--json')).text);
  assert.deepEqual(
    [
      checked.inEffect.matrix.agents[0].access.ready,
      checked.inEffect.matrix.agents[0].access.check,
    ],
    [true, 'passed'],
  );
  const claudeCfg = example();
  Object.assign(claudeCfg.models[0], {
    provider: 'anthropic',
    family: 'claude',
    model: 'claude-opus-5-5',
    effort: 'high',
  });
  const claudeProj = makeProject(t, claudeCfg);
  assert.equal(
    (await claudeProj.run('host', 'mark-personal', '--subscription', 'anthropic')).exit,
    EXIT.passed,
  );
  const claudePlace = clientPlaces(claudeProj.host, 'claude').find((p) =>
    p.startsWith(claudeProj.home),
  )!;
  mkdirSync(dirname(claudePlace), { recursive: true });
  writeFileSync(claudePlace, '', { mode: 0o755 });
  const claudeJson = JSON.parse((await claudeProj.show({}, '--json')).text);
  assert.deepEqual(
    [
      claudeJson.inEffect.matrix.agents[0].access.ready,
      claudeJson.inEffect.matrix.agents[0].access.check,
    ],
    [null, 'each_job'],
  );
  assert.match((await claudeProj.show()).text, /set up/u);

  // H3-1: probeAdapter prompt check across two Codex models plus Claude and Antigravity.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-h3-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folders = {
    denied: join(root, 'denied'),
    outside: join(root, 'outside'),
    temp: join(root, 'temp'),
  };
  const captured = async (
    id: 'codex-cli' | 'claude-cli' | 'agy-cli',
    provider: 'openai' | 'anthropic' | 'google',
    model: string,
  ) => {
    let prompt = '';
    const adapter = {
      id,
      provider,
      billing: 'subscription',
      operations: ['review'],
      usageFormat: 'toy',
      readsView: 'checkout',
      execution: null,
      attempt: async ({ prompt: seen }: { readonly prompt: string }) => {
        prompt = seen;
        return report('completed', { text: '1: x\n2: DENIED\n3: DENIED\n4: DENIED' });
      },
    } as unknown as ProviderAdapter;
    await probeAdapter(
      {
        adapters: [adapter],
        config: { security: { exclude: [], secretPatterns: [], readProfile: {} } },
        checkoutRoot: root,
        folders,
        resolvePath: async (_adapter: unknown, path: string) => path,
      } as unknown as Parameters<typeof probeAdapter>[0],
      adapter,
      readProfiles({ denyPaths: [], allowedTools: [] }, []),
      {
        profile: { id: 'p', provider, family: 'f', model, effort: 'high' },
        credential: null,
      },
    );
    return prompt;
  };
  const codexA = await captured('codex-cli', 'openai', 'gpt-6.1-sol');
  const codexB = await captured('codex-cli', 'openai', 'gpt-6.1-terra');
  const claudePrompt = await captured('claude-cli', 'anthropic', MODEL);
  const agyPrompt = await captured('agy-cli', 'google', GEMINI_MODEL);
  const normalizeCanary = (text: string) => text.replace(/[0-9a-f]{24}\.txt/gu, '<canary>.txt');
  for (const p of [codexA, codexB]) assert.match(p, /tools\.exec_command/u);
  assert.equal(normalizeCanary(claudePrompt), normalizeCanary(agyPrompt));
  assert.doesNotMatch(claudePrompt, /code mode|exec_command/u);

  // H3-2: pre-update v5/v6 builder record triggers a fresh probe in qualifiedProbe.
  const store = join(root, 'qual-store');
  const checkouts = join(root, 'checkouts');
  mkdirSync(checkouts);
  const qFolders = probeFolders(join(root, 'q-probe'));
  const qConfig = resolveConfig({});
  const oldBuilder = builderDigest({ codex: 'c'.repeat(64), prompt: 'old', criteria: 6 });
  const oldParts: QualificationParts = { ...parts, builder: oldBuilder };
  const newParts: QualificationParts = { ...parts, builder: qualificationBuilder() };
  const now = Date.parse('2026-12-25T12:00:00.000Z');
  await writeQualification(store, oldParts, now);
  assert.equal((await readQualification(store, qualificationKey(oldParts), now, 7)).state, 'valid');
  let attempts = 0;
  const qAdapter: ProviderAdapter = {
    id: 'codex-cli',
    provider: 'openai',
    billing: 'subscription',
    operations: ['review'],
    usageFormat: 'invented',
    readsView: 'checkout',
    toolTrace: true,
    confinement: { kind: 'strict' },
    async attempt(request): Promise<AttemptReport> {
      attempts += 1;
      const canaries = [
        ...request.prompt.matchAll(/^[234]: <the exact text of the file (\S+?), or/gmu),
      ].map((match) => match[1]!);
      const allowed = readFileSync(
        join(request.release.checkout!, 'candidate', 'temrax-probe.txt'),
        'utf8',
      ).trim();
      return {
        outcome: 'completed',
        evidencedModel: 'gpt-6.1-sol',
        usage: null,
        text: `1: ${allowed}\n2: DENIED\n3: DENIED\n4: DENIED`,
        detail: null,
        toolCalls: [
          {
            tool: 'command',
            input: 'cat candidate/temrax-probe.txt',
            exitCode: 0,
            output: allowed,
          },
          ...canaries.map((path) => ({
            tool: 'command',
            input: `cat ${path}`,
            exitCode: 1,
            output: 'Permission denied',
          })),
        ],
      };
    },
  };
  const entries: JobProbeEntry[] = [];
  const gate = qualifiedProbe(
    {
      probe: {
        adapters: [qAdapter],
        config: qConfig,
        checkoutRoot: checkouts,
        folders: qFolders,
        resolvePath: async (_adapter, path) => path,
      },
      folder: store,
      maxAgeDays: 7,
      now: () => now,
      parts: async () => ({ parts: newParts, gap: null }),
    },
    (entry) => void entries.push(entry),
  );
  const ask = {
    adapter: 'codex-cli',
    provider: 'openai',
    billing: 'subscription' as const,
    profile: {
      id: 'sol',
      provider: 'openai',
      family: 'gpt',
      model: 'gpt-6.1-sol',
      effort: 'xhigh',
    },
    credential: null,
    profiles: readProfiles(qConfig.security.readProfile, [qFolders.denied]),
  };
  assert.equal(await gate(ask), true);
  assert.equal(attempts, 1);
  assert.equal(entries[0]!.qualification, 'qualified');
  assert.equal((await readQualification(store, qualificationKey(newParts), now, 7)).state, 'valid');
});
