import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { gitGovernanceStore } from '@temrax/verify';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { pullAnswer } from '../../vcs-github/test/support/world.ts';
import { makeProject } from './support/agents-world.ts';
import { gitPath, MODEL, RELEASE } from './support/world.ts';
import { CONFIG, API_MODEL, ANSWER, git, onPlatform } from './support/review-platform.ts';
import { gateJudgement } from './support/review-github.ts';

function selection(
  t: TestContext,
  order = ['sol', 'low', 'high', 'claude-author'],
  writtenBy?: readonly object[],
) {
  const names = ['low', 'high'].map((effort) => ({
    id: effort,
    effort,
    model: 'gemini-4-neon',
    provider: 'google',
    family: 'gemini',
  }));
  const config = {
    ...CONFIG,
    ...(writtenBy ? { schemaVersion: 10, review: { ...CONFIG.review, writtenBy } } : {}),
    models: [
      ...[...CONFIG.models, ...names],
      { ...names[0]!, id: 'outside', effort: 'medium' },
      { ...names[0]!, id: 'elsewhere', effort: 'minimal' },
    ],
    router: {
      ...CONFIG.router,
      assignments: [
        { role: 'code-review', profiles: order },
        { role: 'other', profiles: ['elsewhere'] },
      ],
    },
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

test('selection oracle: the list of the author decides, by itself, on request and after a failure', async (t) => {
  const listOf = (family: string, ...profiles: string[]) => ({
    role: 'code-review',
    family,
    profiles,
  });
  const others = listOf('gpt', 'claude-author');
  const { p, config, calls, unavailable, check } = selection(
    t,
    ['sol'],
    [listOf('claude', 'high', 'low'), others],
  );
  // Without a declaration any list of the role may hold the named profile.
  for (const listed of ['high', 'sol'])
    assert.equal(await check('status', listed), EXIT.passed, JSON.stringify(p.last()));
  for (const unlisted of ['outside', 'elsewhere']) {
    assert.equal(await check('status', unlisted), EXIT.refused, unlisted);
    assert.equal(p.last().refusal, 'profile_not_eligible');
  }
  // With one only the list of this author counts.
  assert.equal(await check('run', 'sol', [author]), EXIT.refused);
  assert.equal(p.last().refusal, 'profile_not_eligible');
  assert.deepEqual(calls, []);
  unavailable.add('HIGH');
  assert.equal(await check('run', undefined, [author]), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual(
    new Set(calls),
    new Set(['count HIGH', 'review HIGH', 'count LOW', 'review LOW']),
  );
  assert.equal(p.verdicts()[0]?.profile.used.id, 'low');
  // Afterwards only a change of its own list ends the review.
  const setLists = (...writtenBy: object[]) => {
    const base = { ...config, review: { ...config.review, writtenBy } };
    p.tip = p.commitOn(p.tip, { 'temrax.config.json': JSON.stringify(base) });
  };
  calls.length = 0;
  setLists(listOf('claude', 'low', 'high'), listOf('gpt', 'high'));
  assert.equal(await check('status'), EXIT.passed, JSON.stringify(p.last()));
  assert.equal(p.last().plan.status, 'current');
  setLists(listOf('claude', 'high'), listOf('gpt', 'low'));
  assert.equal(await check('status'), EXIT.refused, JSON.stringify(p.last()));
  assert.equal(p.last().refusal, 'profile_not_eligible');
  assert.deepEqual(calls, []);
});

test('after the ring command review run asks the reviewer that temrax agents names for each vendor', async (t) => {
  const start = selection(t, ['sol', 'high', 'claude-author']);
  const required = [{ role: 'code-review', paths: 'repository' }];
  const project = makeProject(t, {
    ...{ ...start.config, schemaVersion: 10 },
    review: { ...start.config.review, required },
  });
  const ring = [
    ...['--written-by', 'anthropic', '--by', 'openai'],
    ...['--written-by', 'openai', '--by', 'google'],
    ...['--written-by', 'google', '--by', 'anthropic'],
  ];
  const { exit, text } = await project.run(
    'agents',
    'review',
    '--repository',
    project.folder,
    ...ring,
  );
  assert.equal(exit, EXIT.passed, text);
  const { workingFolder } = JSON.parse((await project.show({}, '--json')).text);
  const file = readFileSync(join(project.folder, 'temrax.config.json'), 'utf8');
  for (const entry of [
    author,
    { kind: 'author', family: 'gpt', model: API_MODEL },
    { kind: 'author', family: 'gemini', model: 'gemini-4-neon' },
  ]) {
    const { p, check } = selection(t);
    p.tip = p.commitOn(p.tip, { 'temrax.config.json': file });
    p.head = p.commitOn(p.tip, { 'example.ts': 'export const changed = 1;\n' });
    await check('run', undefined, [entry]);
    const { attempts } = JSON.parse(readFileSync(p.last().result, 'utf8'));
    const { reviewer } = workingFolder.matrix.pairings.find(
      ({ author: written }: { author: { family: string } }) => written.family === entry.family,
    );
    if (entry.family === 'gemini') {
      // Anthropic reviews through its client, and none is given here. No other vendor is asked instead.
      assert.equal(reviewer.provider, 'anthropic');
      assert.deepEqual([p.last().cause, attempts], ['route_unsupported', []]);
      assert.match(p.last().message, /provider anthropic /u);
      continue;
    }
    assert.equal(reviewer.id, { claude: 'sol', gpt: 'high' }[entry.family]);
    assert.deepEqual(
      attempts.map(({ model, effort }: { model: string; effort: string }) => [model, effort]),
      [[reviewer.model, reviewer.effort]],
    );
  }
});

test('selection oracle: a review from before the lists stays valid when lists for others come', async (t) => {
  const { p, config, calls, check } = selection(t);
  // Only the author lists change after approval. Introducing a requirement would itself invalidate it.
  const required = [{ role: 'code-review', paths: 'repository' }];
  const initial = { ...config, review: { ...config.review, required } };
  p.tip = p.commitOn(p.tip, { 'temrax.config.json': JSON.stringify(initial) });
  p.head = p.commitOn(p.tip, { 'example.ts': 'export const changed = 1;\n' });
  assert.equal(await check('run', 'high', [author]), EXIT.passed, JSON.stringify(p.last()));
  const { digest } = p.last().record;
  const before = p.verdicts();
  const setLists = (...lists: (readonly [family: string, profile: string])[]) => {
    const writtenBy = lists.map(([family, id]) => ({
      role: 'code-review',
      family,
      profiles: [id],
    }));
    const review = { ...config.review, required, writtenBy };
    const base = { ...config, schemaVersion: 10, review };
    p.tip = p.commitOn(p.tip, { 'temrax.config.json': JSON.stringify(base) });
  };
  calls.length = 0;
  // Then one for its own author that names the same reviewer.
  for (const lists of [
    [['gpt', 'low']],
    [
      ['gpt', 'low'],
      ['claude', 'high'],
    ],
  ] as const) {
    setLists(...lists);
    for (const sub of ['status', 'run'] as const) {
      assert.equal(await check(sub), EXIT.passed, JSON.stringify(p.last()));
      assert.equal(sub === 'status' ? p.last().plan.status : p.last().status, 'current');
    }
    assert.deepEqual((await gateJudgement(p, p.host)).counted.verdicts, [digest]);
  }
  assert.deepEqual([calls, p.verdicts()], [[], before]);
  setLists(['claude', 'low']);
  assert.equal(await check('status'), EXIT.refused, JSON.stringify(p.last()));
  assert.equal(p.last().refusal, 'profile_not_eligible');
  assert.deepEqual((await gateJudgement(p, p.host)).counted.verdicts, []);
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
  // The first model was not available, so the answer names the one that took its place.
  const { model, effort, commit, verdict } = p.last().reviewed;
  assert.deepEqual([model, effort, commit, verdict], ['gemini-4-neon', 'high', p.head, 'APPROVE']);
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

for (const protectedHelper of [false, true])
  test(
    protectedHelper
      ? 'a refresh sends only visible PR paths and assigns QA only to authored changes'
      : 'a QA path alone does not force a review refresh for an upstream helper',
    async (t) => {
      // The first reviewer can read both authored files. The refresh uses the same role
      // with a narrower release. Only the imported base file belongs in the short delta.
      const { p, config, check, prompts } = selection(t);
      const base = {
        ...config,
        schemaVersion: 8,
        review: {
          ...config.review,
          rounds: 1,
          shortCheck: true,
          ...(protectedHelper ? { required: [{ role: 'code-review', paths: 'repository' }] } : {}),
        },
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
      const original = p.verdicts();
      p.tip = p.commitOn(p.tip, { 'other.ts': 'export const other = 2;\n' });
      if (!protectedHelper) {
        assert.equal(await check('status', 'sol'), EXIT.passed, JSON.stringify(p.last()));
        assert.equal(p.last().plan.status, 'current');
        assert.equal(await check('run', 'high'), EXIT.refused);
        assert.equal(p.last().refusal, 'record_mismatch');
        assert.deepEqual(prompts, []);
        assert.deepEqual(p.verdicts(), original);
        return;
      }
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
    },
  );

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

test('T13: review run stores a verdict for merge base and head on non-main default branch develop and non-default target branches', async (t) => {
  for (const baseRefName of ['develop', 'main', 'feature/parent']) {
    const p = onPlatform(t, CONFIG);
    const host: Host = {
      ...p.host,
      github: () => ({
        run: async () => ({
          exit: 0,
          stdout: Buffer.from(
            pullAnswer(
              {
                headRefOid: p.head,
                baseRefName,
                baseRef: { target: { oid: p.tip } },
              },
              { mergeQueue: null, defaultBranchRef: { name: 'develop' } },
            ),
          ),
        }),
      }),
    };
    assert.equal(await run(p.args('run'), host), EXIT.passed, JSON.stringify(p.last()));
    assert.equal(p.last().status, 'written', baseRefName);
    assert.equal(p.verdicts().length, 1, baseRefName);
    assert.equal(p.verdicts()[0]!.binding.head, p.head, baseRefName);
    assert.equal(p.verdicts()[0]!.binding.base, p.tip, baseRefName);
  }
});
