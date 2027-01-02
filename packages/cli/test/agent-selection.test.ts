import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { writeModelSnapshot } from '../src/agents/model-store.ts';
import type { ModelSourceKey } from '../src/agents/model-store.ts';
import { run } from '../src/cli.ts';
import { placesOf } from '../src/places.ts';
import { EXIT } from '../src/outcome.ts';
import { agentsModel } from '../src/ui/agents-model.ts';
import { makeProject, verifyOnly } from './support/agents-world.ts';
import { gitPath, KEY_VALUE } from './support/world.ts';

type Project = ReturnType<typeof makeProject>;
const config = (p: Project) => readFileSync(join(p.folder, 'temrax.config.json'), 'utf8');
const change = (p: Project, ...args: string[]) =>
  p.run('agents', 'set', '--repository', p.folder, ...args);
const page = (p: Project) => agentsModel({ repository: p.folder, git: gitPath() }, p.host);
const scripts = ['overview.js', 'agents.js']
  .map((name) => readFileSync(new URL('../src/ui/page/' + name, import.meta.url), 'utf8'))
  .join('\n');
const evaluate = (data: unknown, script: string) =>
  JSON.parse(runInNewContext(scripts + '; JSON.stringify(' + script + ')', { data }));
const readLists = (
  p: Project,
  source: ModelSourceKey,
  entries: Record<string, string[] | null>,
) => {
  writeModelSnapshot(p.host, {
    schemaVersion: 1,
    source,
    fetchedAt: '2025-01-01T00:00:00.000Z',
    ...(source === 'codex'
      ? { program: { label: 'Example client 7', version: '7', path: 'private-test-location' } }
      : {}),
    models: Object.entries(entries).map(([name, efforts]) => ({
      name,
      efforts,
      effortBasis: efforts === null ? 'unknown' : 'source',
    })),
  });
};

test('a list belongs to one column, even without a price, and the page keeps locations private', async (t) => {
  const p = makeProject(t, verifyOnly);
  readLists(p, 'codex', { 'sample-two': ['medium', 'ultra'], 'sample-one': ['medium'] });
  readLists(p, 'claude-code', {});
  readLists(p, 'openai', { 'sample-api': null });
  const before = config(p);
  const data = await page(p);
  assert.equal(JSON.stringify(data).includes('private-test-location'), false);
  assert.deepEqual(evaluate(data, "agAvailableModels(data,'codex').map(x=>x.model)"), [
    'sample-one',
    'sample-two',
  ]);
  assert.deepEqual(evaluate(data, "agAvailableModels(data,'claude-code')"), []);
  assert.deepEqual(
    evaluate(
      data,
      "agAvailableModels(data,'temrax').filter(x=>x.provider==='openai').map(x=>x.model)",
    ),
    ['sample-api'],
  );
  assert.deepEqual(evaluate(data, "agFreeProviders(data,'temrax').map(x=>x[0])"), [
    'anthropic',
    'google',
  ]);
  assert.deepEqual(evaluate(data, "agFreeProviders(data,'claude-code')"), []);
  assert.deepEqual(evaluate(data, "agEffortsFor(data,'openai','sample-two','codex')"), [
    'medium',
    'ultra',
  ]);
  assert.match(evaluate(data, 'agExamplePrompts(data)[0][1]'), /sample-.* in Codex/u);
  const local = await p.run('agents', 'models');
  assert.equal(local.exit, EXIT.passed);
  assert.match(local.text, /days ago/u);
  assert.match(local.text, /Empty list/u);
  assert.match(local.text, /sample-api · effort not confirmed by the vendor/u);
  assert.equal(config(p), before);
  const args = ['--agent', 'designer', '--client', 'codex', '--models'];
  const problem = evaluate(
    data,
    "agChoiceProblem(data,'codex',{provider:'openai',model:'sample-tw',effort:'medium'})",
  );
  assert.match(problem, /Try sample-two.*Example client 7.*--unchecked/u);
  const miss = await change(p, ...args, 'sample-tw:medium');
  assert.equal(miss.exit, EXIT.refused);
  assert.match(miss.text, /Try sample-two.*Example client 7 .*private-test-location.*--unchecked/u);
  assert.doesNotMatch(miss.text, /--refresh/u);
  assert.equal((await change(p, ...args, 'sample-api:medium')).exit, EXIT.refused);
  assert.equal((await change(p, ...args, 'sample-two:high', '--unchecked')).exit, EXIT.refused);
  assert.equal(config(p), before);
  const valid = await change(p, ...args, 'sample-two:ultra,sample-one:medium');
  assert.equal(valid.exit, EXIT.passed, valid.text);
  assert.deepEqual(
    JSON.parse(config(p)).models.map((x: { model: string; effort: string }) => [x.model, x.effort]),
    [
      ['sample-two', 'ultra'],
      ['sample-one', 'medium'],
    ],
  );
  const written = config(p);
  readLists(p, 'codex', { 'sample-one': ['medium'] });
  const refreshed = await page(p);
  assert.match(
    evaluate(
      refreshed,
      "agChangesProblem(data,[{starter:'codex',models:[{provider:'openai',model:'sample-two',effort:'ultra'}]}])",
    ),
    /Try sample-one/u,
  );
  assert.equal((await change(p, ...args, 'sample-two:medium')).exit, EXIT.refused);
  assert.equal(config(p), written);
  assert.equal((await change(p, '--budget', '22')).exit, EXIT.passed);
  assert.deepEqual(JSON.parse(config(p)).agents, JSON.parse(written).agents);
});

test('explicit exceptions keep stale-file and level checks, an absent list differs from an empty list', async (t) => {
  const p = makeProject(t, verifyOnly);
  readLists(p, 'claude-code', {});
  const args = ['--agent', 'helper', '--client', 'claude-code', '--models', 'sample:high'];
  const before = config(p);
  const denied = await change(p, ...args);
  assert.equal(denied.exit, EXIT.refused);
  assert.match(denied.text, /list is empty/u);
  assert.equal(
    (await change(p, ...args, '--unchecked', '--expect', '000000000000')).exit,
    EXIT.refused,
  );
  assert.equal(config(p), before);
  const saved = await change(p, ...args, '--unchecked');
  assert.equal(saved.exit, EXIT.passed, saved.text);
  assert.match(saved.text, /Saved sample unchecked/u);
  readLists(p, 'claude-code', { sample: [] });
  const prior = config(p);
  assert.equal((await change(p, ...args)).exit, EXIT.passed);
  const changed = [...args.slice(0, -1), 'sample:medium'];
  assert.equal((await change(p, ...changed)).exit, EXIT.refused);
  assert.equal((await change(p, ...changed, '--unchecked')).exit, EXIT.refused);
  assert.equal(config(p), prior);
  const noEffort = await change(p, ...args.slice(0, -1), 'sample:none');
  assert.equal(noEffort.exit, EXIT.passed, noEffort.text);
  const open = await change(
    p,
    '--agent',
    'inventor',
    '--client',
    'codex',
    '--models',
    'openai/brand-new:high',
  );
  assert.equal(open.exit, EXIT.passed, open.text);
  assert.match(open.text, /not checked/u);
});

test('router and image choices consult the vendor even with a client snapshot', async (t) => {
  const p = makeProject(t, verifyOnly);
  readLists(p, 'openai', { 'api-only': null });
  readLists(p, 'codex', { 'client-only': ['high'] });
  const before = config(p);
  const args = ['--agent', 'selector', '--models'];
  assert.equal((await change(p, ...args, 'openai/client-only:high')).exit, EXIT.refused);
  assert.equal((await change(p, '--image', 'on')).exit, EXIT.refused);
  assert.equal(config(p), before);
  const saved = await change(p, ...args, 'openai/api-only:high', '--image', 'openai/api-only:high');
  assert.equal(saved.exit, EXIT.passed, saved.text);
  assert.match(saved.text, /not confirmed by the vendor/u);
  assert.deepEqual(
    JSON.parse(config(p)).models.map((x: { model: string }) => x.model),
    ['api-only'],
  );
});

test('refresh and a first edit show which client lookup failed without echoing its reply', async (t) => {
  const p = makeProject(t, verifyOnly);
  const host = {
    ...p.host,
    programFolders: [p.host.home],
    environment: { ...p.host.environment, PATH: '' },
  };
  const windows = host.platform === 'win32';
  if (!windows)
    writeFileSync(join(host.home, 'codex'), '#!/bin/sh\necho private-reply >&2\nexit 2\n', {
      mode: 0o755,
    });
  const invoke = (...args: string[]) => run(['agents', ...args, '--repository', p.folder], host);
  const expected = windows
    ? 'Codex is not installed.'
    : 'Codex (~/codex) did not answer the sign-in status check.';
  for (const args of [
    ['models', '--refresh'],
    ['set', '--agent', 'inventor', '--client', 'codex', '--models', 'openai/brand-new:high'],
  ]) {
    assert.equal(await invoke(...args), EXIT.passed);
    const output = p.lines.at(-1)!;
    assert.ok(output.includes(expected), output);
    assert.doesNotMatch(output, /private-reply/u);
    assert.ok(!output.includes(host.home));
  }
});

test('only a first edit or explicit refresh asks for data and an offline attempt keeps the list', async (t) => {
  const p = makeProject(t, verifyOnly);
  let requests = 0;
  const host = {
    ...p.host,
    environment: { ...p.host.environment, TEMRAX_OPENAI_API_KEY: KEY_VALUE },
    transport: async () => {
      requests++;
      if (requests === 2) throw Error('offline');
      if (requests === 3) return new Response(null, { status: 401 });
      return Response.json({ data: [{ id: 'gpt-future' }], has_more: false });
    },
  };
  const invoke = (...args: string[]) => run(['agents', ...args, '--repository', p.folder], host);
  const args = ['set', '--agent', 'task', '--models', 'gpt-future:high'];
  const before = config(p);
  await agentsModel({ repository: p.folder, git: gitPath() }, host);
  assert.equal(await invoke('models'), EXIT.passed);
  assert.equal(await invoke(...args, '--expect', '000000000000'), EXIT.refused);
  assert.equal(requests, 0);
  assert.equal(config(p), before);
  assert.equal(await invoke(...args), EXIT.passed, p.lines.at(-1));
  assert.equal(requests, 1);
  const written = config(p);
  assert.equal(await invoke('set', '--agent', 'task', '--models', 'gpt-typo:high'), EXIT.refused);
  assert.equal(requests, 1);
  assert.equal(await invoke('models', '--refresh'), EXIT.passed, p.lines.at(-1));
  assert.equal(requests, 2);
  assert.match(p.lines.at(-1)!, /gpt-future/u);
  assert.doesNotMatch(p.lines.at(-1)!, /temrax keys set/u);
  assert.equal(await invoke('models', '--refresh'), EXIT.passed);
  assert.equal(requests, 3);
  assert.match(p.lines.at(-1)!, /refused\n[^\n]*temrax keys set openai\./u);
  assert.match(p.lines.at(-1)!, /gpt-future/u);
  assert(!p.lines.join('').includes(KEY_VALUE));
  assert.equal(config(p), written);
});

test('unpriced reviewer names retain the selected vendor in the copied command', async (t) => {
  const p = makeProject(t, verifyOnly);
  const setup = await p.run(
    'agents',
    'apply',
    '--setup',
    'review',
    '--writers',
    'claude,codex,antigravity',
    '--pay',
    'subscription',
    '--repository',
    p.folder,
  );
  assert.equal(setup.exit, EXIT.passed, setup.text);
  readLists(p, 'anthropic', { 'model-north': ['high'] });
  readLists(p, 'openai', { 'model-south': null });
  const data = await page(p);
  assert.equal(data.report.workingFolder.state, 'read');
  const line = evaluate(
    data,
    `agBuildReviewCommand([{author:{provider:'openai',model:'model-south',nameToken:agReviewName(data,'openai','model-south')},by:agModelOptions(data).find(x=>x.model==='model-north'&&x.effort==='high')}],data.report.workingFolder.fingerprint)`,
  );
  assert.match(line, /--written-by openai\/model-south --by anthropic\/model-north:high/u);
  const result = await p.run(...line.split(' ').slice(1), '--repository', p.folder);
  assert.equal(result.exit, EXIT.passed, result.text);
  assert(config(p).includes('"model-north"'));
  assert(!config(p).includes('"anthropic/model-north"'));
  const saved = config(p);
  const review = (...args: string[]) =>
    p.run(
      'agents',
      'review',
      '--repository',
      p.folder,
      '--written-by',
      'openai/model-south',
      ...args,
    );
  readLists(p, 'anthropic', { 'model-north': ['low'] });
  assert.equal(
    (await review('--by', 'anthropic/model-north:high', '--unchecked')).exit,
    EXIT.passed,
  );
  assert.equal(config(p), saved);
  assert.equal(
    (await review('--by', 'anthropic/model-north:medium', '--unchecked')).exit,
    EXIT.refused,
  );
  readLists(p, 'anthropic', { 'model-next': ['high'] });
  assert.equal((await review('--by', 'anthropic/model-north:high')).exit, EXIT.passed);
  assert.equal(config(p), saved);
  const unavailable = await p.run(
    'agents',
    'review',
    '--repository',
    p.folder,
    '--written-by',
    'openai',
    '--by',
    'anthropic/model-north:high',
  );
  assert.equal(unavailable.exit, EXIT.refused);
  assert.match(unavailable.text, /Try model-next.*--refresh.*--unchecked/u);
  assert.equal(
    (await review('--by', 'anthropic/model-next:high', '--second', 'anthropic/model-north:high'))
      .exit,
    EXIT.refused,
  );
  assert.equal(config(p), saved);
  const updated = await page(p);
  assert.match(
    evaluate(
      updated,
      "agChangesProblem(data,[{starter:'temrax',models:[{provider:'anthropic',model:'model-north',effort:'high'}]}],'review')",
    ),
    /Try model-next.*--refresh.*agents review with --unchecked/u,
  );
  const author = "{provider:'openai',model:'model-south'}";
  const item = "{provider:'anthropic',model:'model-north',effort:'high'}";
  const validation = (role: string) =>
    evaluate(
      updated,
      `agChangesProblem(data,[{agent:data.workingConfig.${role},author:${author},starter:'temrax',models:[${item}]}],'review')`,
    );
  assert.equal(validation('firstReviews[0]'), null);
  assert.match(validation('secondReviewRole'), /Try model-next/u);
  assert.ok(
    evaluate(
      updated,
      `agReviewOptions(data, ${author},data.workingConfig.firstReviews[0]).some(x=>x.model==='model-north'&&x.effort==='high')`,
    ),
  );
  const missing = evaluate(updated, '[...ovMissingNames(data)]');
  assert(missing.some((s: string) => s.includes('does not list model-north.')));
  const withSecond = await review(
    '--by',
    'anthropic/model-north:high',
    '--second',
    'anthropic/model-next:high',
  );
  assert.equal(withSecond.exit, EXIT.passed, withSecond.text);
  const both = config(p);
  readLists(p, 'anthropic', { 'model-next': ['low'] });
  assert.equal(
    (await review('--by', 'anthropic/model-north:high', '--second', 'anthropic/model-next:high'))
      .exit,
    EXIT.passed,
  );
  assert.equal(
    (
      await review(
        '--by',
        'anthropic/model-north:high',
        '--second',
        'anthropic/model-next:medium',
        '--unchecked',
      )
    ).exit,
    EXIT.refused,
  );
  assert.equal(config(p), both);
  const kept = await review('--by', 'anthropic/model-more:high', '--unchecked');
  assert.equal(kept.exit, EXIT.passed, kept.text);
  assert.match(kept.text, /Saved model-more unchecked/u);
  assert(config(p).includes('"model-more"'));
});

test('a client can offer a model from another vendor and keeps its real family', async (t) => {
  const p = makeProject(t, verifyOnly);
  readLists(p, 'antigravity', { 'claude-opus-5-5': ['high'], 'gemini-example': ['low'] });
  const data = await page(p);
  assert.deepEqual(evaluate(data, "agAvailableModels(data,'antigravity')"), [
    { provider: 'anthropic', model: 'claude-opus-5-5' },
    { provider: 'google', model: 'gemini-example' },
  ]);
  assert.equal(
    evaluate(
      data,
      "agChoiceProblem(data,'antigravity',{provider:'anthropic',model:'claude-opus-5-5',effort:'high'})",
    ),
    null,
  );
  const args = ['--agent', 'helper', '--client', 'antigravity', '--models'];
  const before = config(p);
  assert.equal((await change(p, ...args, 'google/claude-opus-5-5:high')).exit, EXIT.refused);
  assert.equal(config(p), before);
  const answer = await change(p, ...args, 'claude-opus-5-5:high');
  assert.equal(answer.exit, EXIT.passed, answer.text);
  const current = JSON.parse(config(p));
  assert.equal(current.models[0].provider, 'anthropic');
  assert.equal(current.models[0].family, 'claude');
  assert.equal(current.agents[0].client, 'antigravity');
});

test('refresh and first edit refuse another vendor’s key before lookup, just like keys', async (t) => {
  const p = makeProject(t, {
    ...verifyOnly,
    credentials: { names: [{ provider: 'openai', name: 'TEMRAX_ANTHROPIC_API_KEY' }] },
  });
  const before = config(p);
  let requests = 0;
  const host = {
    ...p.host,
    programFolders: [p.host.home],
    environment: { ...p.host.environment, TEMRAX_ANTHROPIC_API_KEY: KEY_VALUE },
    transport: async () => {
      requests++;
      return Response.json({ data: [], has_more: false });
    },
  };
  const invoke = (...args: string[]) => run([...args, '--repository', p.folder], host);
  assert.equal(await invoke('keys'), EXIT.refused);
  const reason = p.lines.at(-1)!;
  assert.match(reason, /name for Anthropic.*wrong vendor/u);
  for (const args of [
    ['agents', 'models', '--refresh'],
    ['agents', 'set', '--agent', 'task', '--models', 'gpt-future:high'],
  ]) {
    const exit = await invoke(...args);
    assert.equal(requests, 0);
    assert.equal(exit, EXIT.refused);
    const refusal = JSON.parse(p.lines.at(-1)!);
    assert.equal(refusal.refusal, 'key_name_shared');
    const suffix = args[1] === 'set' ? ' Nothing was written.' : '';
    assert.equal(refusal.message, JSON.parse(reason).message + suffix);
    assert.equal(config(p), before);
  }
});

test('distinct project names work and a local write failure affects only its own list', async (t) => {
  const p = makeProject(t, {
    ...verifyOnly,
    credentials: {
      names: [
        { provider: 'anthropic', name: 'TEMRAX_FIRST_TEST_KEY' },
        { provider: 'openai', name: 'TEMRAX_SECOND_TEST_KEY' },
      ],
    },
  });
  const host = {
    ...p.host,
    programFolders: [p.host.home],
    environment: {
      ...p.host.environment,
      TEMRAX_FIRST_TEST_KEY: KEY_VALUE,
      TEMRAX_SECOND_TEST_KEY: KEY_VALUE + '2',
    },
    transport: async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      if (url.includes('anthropic')) {
        assert.equal(headers.get('x-api-key'), KEY_VALUE);
        return Response.json({ data: [{ id: 'claude-future' }], has_more: false });
      }
      assert.equal(headers.get('authorization'), 'Bearer ' + KEY_VALUE + '2');
      return Response.json({ data: [{ id: 'gpt-future' }], has_more: false });
    },
  };
  const invoke = (...args: string[]) => run(['agents', ...args, '--repository', p.folder], host);
  mkdirSync(join(placesOf(p.host.home).models, 'anthropic.json'), { recursive: true });
  assert.equal(await invoke('models', '--refresh'), EXIT.passed);
  assert.match(p.lines.at(-1)!, /Anthropic API.*local store/u);
  assert.match(p.lines.at(-1)!, /gpt-future/u);
  assert.equal(
    await invoke('set', '--agent', 'task', '--models', 'anthropic/claude-future:high'),
    EXIT.passed,
  );
  assert.match(p.lines.at(-1)!, /Anthropic API.*local store/u);
});

test('an existing model and effort may move within their cell beside a new choice', async (t) => {
  const p = makeProject(t, verifyOnly);
  const args = ['--agent', 'helper', '--client', 'codex', '--models'];
  readLists(p, 'codex', { old: ['high'], older: ['low'] });
  assert.equal((await change(p, ...args, 'old:high,older:low')).exit, EXIT.passed);
  readLists(p, 'codex', { old: ['low'], fresh: ['medium'] });
  const before = config(p);
  assert.equal((await change(p, ...args, 'old:medium', '--unchecked')).exit, EXIT.refused);
  assert.equal(
    (await change(p, '--agent', 'other', '--client', 'codex', '--models', 'older:low')).exit,
    EXIT.refused,
  );
  assert.equal(config(p), before);
  const data = await page(p);
  const models =
    "[{provider:'openai',model:'older',effort:'low'},{provider:'openai',model:'old',effort:'high'},{provider:'openai',model:'fresh',effort:'medium'}]";
  const problem = (agent: string) =>
    evaluate(data, `agChangesProblem(data,[{agent:'${agent}',starter:'codex',models:${models}}])`);
  assert.equal(problem('helper'), null);
  assert.match(problem('other'), /does not list older/u);
  const result = await change(p, ...args, 'older:low,old:high,fresh:medium');
  assert.equal(result.exit, EXIT.passed, result.text);
  const file = JSON.parse(config(p));
  assert.deepEqual(
    file.agents[0].profiles.map(
      (id: string) => file.models.find((entry: { id: string }) => entry.id === id).model,
    ),
    ['older', 'old', 'fresh'],
  );
});

test('a vendor-confirmed level wins over the adapter even with --unchecked', async (t) => {
  const p = makeProject(t, verifyOnly);
  const host = {
    ...p.host,
    environment: { ...p.host.environment, TEMRAX_ANTHROPIC_API_KEY: KEY_VALUE },
    transport: async () =>
      Response.json({
        data: [
          {
            id: 'claude-future',
            capabilities: {
              effort: {
                supported: true,
                low: { supported: true },
                medium: { supported: true },
                high: { supported: true },
                max: { supported: true },
                xhigh: { supported: false },
              },
            },
          },
        ],
        has_more: false,
      }),
  };
  const before = config(p);
  const choose = (effort: string) =>
    run(
      [
        'agents',
        'set',
        '--repository',
        p.folder,
        '--agent',
        'helper',
        '--models',
        'anthropic/claude-future:' + effort,
        '--unchecked',
      ],
      host,
    );
  assert.equal(await choose('xhigh'), EXIT.refused);
  assert.match(p.lines.at(-1)!, /one of the efforts low, medium, high, max/u);
  assert.equal(config(p), before);
  assert.equal(await choose('high'), EXIT.passed);
});
