import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { gitGovernanceStore } from '@temrax/verify';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { ANSWER, API_MODEL, CONFIG, git, onPlatform } from './support/review-platform.ts';
import { gitPath, MODEL, RELEASE } from './support/world.ts';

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

test('selection oracle: a current record requires the same profile and an eligible union of authors', async (t) => {
  const { p, calls, check } = selection(t);
  assert.equal(await check('run', 'high', [author, writer]), EXIT.passed, JSON.stringify(p.last()));
  const before = p.verdicts();
  for (const [id, entries, expected] of [
    ['high', [writer, author, writer], 'current'],
    [undefined, [writer, author], 'current'],
    ['low', [author, writer], 'record_mismatch'],
    ['high', [author], 'current'],
    [undefined, [author], 'current'],
    ['high', [author, { ...writer, kind: 'co-author' }], 'current'],
    ['high', [author, { ...writer, model: 'a-different-model' }], 'current'],
    ['high', [author, { ...writer, family: 'gemini' }], 'author_unknown'],
    [
      'high',
      [author, { ...writer, family: 'gemini', model: 'gemini-4-neon' }],
      'profile_not_eligible',
    ],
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
  // with a narrower release. Only the imported base file belongs in the short delta.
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
    'example.ts': "import { other } from './other.ts';\nexport const example = other;\n",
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

for (const team of [false, true])
  test(
    'role result stores charged entries and retains the acting account, team: ' + team,
    async (t) => {
      const p = onPlatform(
        t,
        team
          ? {
              ...CONFIG,
              ...teamProject,
              mergeGovernance: { ...CONFIG.mergeGovernance, ...teamProject.mergeGovernance },
            }
          : CONFIG,
      );
      p.api.answer = 'finished\nChecks completed.';
      const login = 'Example-Developer';
      const host: Host = {
        ...p.host,
        github: (gh) => ({
          run: async (args, input, limit) =>
            args.some((field) => field.includes('viewer'))
              ? { exit: 0, stdout: Buffer.from(JSON.stringify({ data: { viewer: { login } } })) }
              : p.host.github!(gh).run(args, input, limit),
        }),
      };
      const args = p.args('run', [
        '--operation',
        'role',
        ...(team ? ['--ci', 'github-actions'] : []),
      ]);
      assert.equal(await run(args, host), EXIT.passed, JSON.stringify(p.last()));
      const stored = await gitGovernanceStore(
        { repository: p.world.repository, git: gitPath() },
        'role-result',
      ).list();
      assert.equal(stored.length, 1);
      const result = stored[0]!.record;
      assert.equal(result.operation, 'role');
      assert.equal(result.schemaVersion, 4);
      assert.ok(result.contentKey.judged.length > 0);
      assert.deepEqual(result.team, team ? { account: login } : null);
    },
  );

test('after an empty commit a third family is eligible and the reviewer family is not', async (t) => {
  const { p, check, calls } = selection(t);
  assert.equal(await check('run', 'high', [author]), EXIT.passed);
  const before = p.verdicts();
  p.head = git(p.world.repository, [
    '-c',
    'user.name=Example',
    '-c',
    'user.email=example@example.invalid',
    'commit-tree',
    p.head + '^{tree}',
    '-p',
    p.head,
    '-m',
    'empty',
  ]);
  for (const sub of ['status', 'run'] as const) {
    assert.equal(await check(sub, 'high', [author, writer]), EXIT.passed, JSON.stringify(p.last()));
    assert.equal(sub === 'status' ? p.last().plan.status : p.last().status, 'current');
    assert.equal(
      await check(sub, 'high', [author, { ...writer, family: 'gemini', model: 'gemini-4-neon' }]),
      EXIT.refused,
    );
    assert.equal(p.last().refusal, 'profile_not_eligible');
  }
  assert.deepEqual(p.verdicts(), before);
  assert.deepEqual(calls, ['count HIGH', 'review HIGH']);
});
