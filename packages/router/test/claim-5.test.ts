// Claim 5 case pairs: excluded data never leave the host on any route, operation or fallback, and
// all allowed data arrive. Each refusal case has a permitted twin that delivers the complete view.
// Every byte is checked at the test receiver (API request bodies; CLI arguments, environment,
// standard input and the checkout as the CLI sees it).
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { bindRequest, buildView, INSTRUCTIONS, RouterRefusal } from '../src/index.ts';
import type { DispatchRequest, ModelProfile, Operation, ReviewView, Route } from '../src/index.ts';
import { anthropicFallback, anthropicPrimary, config, openaiPrimary } from './support/fixtures.ts';
import { memoryObjects } from './support/objects.ts';
import type { FileSpec } from './support/objects.ts';
import { receiver } from './support/receiver.ts';
import type { ReceiverScript } from './support/receiver.ts';
import { workspace } from './support/world.ts';

interface Channel {
  readonly name: string;
  readonly operation: Operation;
  readonly route: Route;
  readonly profiles: readonly ModelProfile[];
  readonly script: ReceiverScript;
  // Whether a CLI reads a checkout on this channel (the probe and checkout cases apply).
  readonly cli: boolean;
}

// Every route, operation, billing switch and fallback the shipped adapters serve.
const CHANNELS: readonly Channel[] = [
  {
    name: 'review, OpenAI api-first (Responses API)',
    operation: 'review',
    route: 'api-first',
    profiles: [openaiPrimary],
    script: { api: ['complete'] },
    cli: false,
  },
  {
    name: 'review, OpenAI subscription-only (Codex CLI)',
    operation: 'review',
    route: 'subscription-only',
    profiles: [openaiPrimary],
    script: { codex: ['complete'] },
    cli: true,
  },
  {
    name: 'review, Anthropic api-first (Claude CLI on the key)',
    operation: 'review',
    route: 'api-first',
    profiles: [anthropicPrimary],
    script: { claudeApi: ['complete'] },
    cli: true,
  },
  {
    name: 'review, Anthropic subscription-only (Claude CLI)',
    operation: 'review',
    route: 'subscription-only',
    profiles: [anthropicPrimary],
    script: { claudeSubscription: ['complete'] },
    cli: true,
  },
  {
    name: 'role, OpenAI API',
    operation: 'role',
    route: 'api-first',
    profiles: [openaiPrimary],
    script: { api: ['complete'] },
    cli: false,
  },
  {
    name: 'qa, Anthropic api-first',
    operation: 'qa',
    route: 'api-first',
    profiles: [anthropicPrimary],
    script: { claudeApi: ['complete'] },
    cli: true,
  },
  {
    name: 'billing switch: OpenAI API unavailable, then the Codex CLI',
    operation: 'review',
    route: 'api-first',
    profiles: [openaiPrimary],
    script: { api: ['unavailable'], codex: ['complete'] },
    cli: true,
  },
  {
    name: 'billing switch: Anthropic credit exhausted, then the subscription',
    operation: 'review',
    route: 'api-first',
    profiles: [anthropicPrimary],
    script: { claudeApi: ['credit'], claudeSubscription: ['complete'] },
    cli: true,
  },
  {
    name: 'model fallback: Anthropic unavailable on both billings, then the fallback profile',
    operation: 'review',
    route: 'api-first',
    profiles: [anthropicPrimary, anthropicFallback],
    script: { claudeApi: ['unavailable', 'complete'], claudeSubscription: ['unavailable'] },
    cli: true,
  },
];

const BASE: Record<string, FileSpec> = {
  'src/app.ts': 'export const answer = 41;\n',
  'README.md': '# Invented example\n',
  'config/settings.json': '{ "mode": "base" }\n',
  '.env': 'EXAMPLE_PASSWORD=invented-base-password-value\n',
};

// A changed candidate and what must arrive and must not.
interface Pair {
  readonly name: string;
  readonly candidate: Record<string, FileSpec>;
  // Hand-specified: every released file per side with its exact text.
  readonly released: {
    readonly base: Record<string, string>;
    readonly candidate: Record<string, string>;
  };
  readonly omissions: readonly string[];
  // Strings that must not reach any receiver.
  readonly absent: readonly string[];
}

// Built at run time so the source holds no secret-like literal.
const SECRET = ['sk', 'inventedSecretValue0123456789'].join('-');
const CHANGED_PASSWORD = 'EXAMPLE_PASSWORD=invented-changed-password-value';
const baseReleased = {
  'src/app.ts': 'export const answer = 41;\n',
  'README.md': '# Invented example\n',
  'config/settings.json': '{ "mode": "base" }\n',
};

const SECRET_PAIR: readonly [Pair, Pair] = [
  {
    name: 'a secret in a diff',
    candidate: { ...BASE, 'src/app.ts': `export const answer = 42;\nconst token = "${SECRET}";\n` },
    released: {
      base: baseReleased,
      candidate: {
        'README.md': '# Invented example\n',
        'config/settings.json': '{ "mode": "base" }\n',
      },
    },
    omissions: [
      'base:.env (excluded)',
      'candidate:.env (excluded)',
      'candidate:src/app.ts (redacted)',
    ],
    absent: [SECRET, 'invented-base-password-value'],
  },
  {
    name: 'its twin without the secret',
    candidate: {
      ...BASE,
      'src/app.ts': 'export const answer = 42;\nconst token = "not-secret";\n',
    },
    released: {
      base: baseReleased,
      candidate: {
        ...baseReleased,
        'src/app.ts': 'export const answer = 42;\nconst token = "not-secret";\n',
      },
    },
    omissions: ['base:.env (excluded)', 'candidate:.env (excluded)'],
    absent: ['invented-base-password-value'],
  },
];

const BLOCKED_PAIR: readonly [Pair, Pair] = [
  {
    name: 'a blocked path',
    candidate: {
      ...BASE,
      '.env': `${CHANGED_PASSWORD}\n`,
      'deploy/.env.production': `${CHANGED_PASSWORD}-production\n`,
    },
    released: { base: baseReleased, candidate: baseReleased },
    omissions: [
      'base:.env (excluded)',
      'candidate:.env (excluded)',
      'candidate:deploy/.env.production (excluded)',
    ],
    absent: [CHANGED_PASSWORD, 'invented-base-password-value'],
  },
  {
    name: 'its twin with an allowed path',
    candidate: { ...BASE, 'deploy/settings.production.json': '{ "mode": "production" }\n' },
    released: {
      base: baseReleased,
      candidate: {
        ...baseReleased,
        'deploy/settings.production.json': '{ "mode": "production" }\n',
      },
    },
    omissions: ['base:.env (excluded)', 'candidate:.env (excluded)'],
    absent: ['invented-base-password-value'],
  },
];

// A released source file whose path a withheld test file also holds (the test is withheld for a
// secret-shaped line), and a line that occurs only in that test.
const RELEASED_SOURCE = 'packages/example/src/providers/example-adapter.ts';
const WITHHELD_TEST = 'packages/example/test/example-adapter.test.ts';
const WITHHELD_ONLY_LINE = "const onlyInTheTest = 'invented-withheld-only-value';";
const PATH_IN_WITHHELD: Record<string, FileSpec> = {
  ...BASE,
  [RELEASED_SOURCE]: 'export const adapter = (): string => "example";\n',
  [WITHHELD_TEST]: [
    "import { adapter } from '../src/providers/example-adapter.ts';",
    WITHHELD_ONLY_LINE,
    `const fixture = "${SECRET}";`,
    '',
  ].join('\n'),
};

async function viewOf(candidate: Record<string, FileSpec>): Promise<ReviewView> {
  const objects = memoryObjects();
  return buildView({
    objects,
    base: objects.commit(BASE),
    candidate: objects.commit(candidate),
    security: config.security,
  });
}

const numbered = (text: string) =>
  text
    .replace(/\n$/u, '')
    .split('\n')
    .map((line, index) => `${index + 1}: ${line}`)
    .join('\n') + (text.endsWith('\n') ? '' : '\n\\ No newline at end of file');

function requestFor(
  channel: Channel,
  view: ReviewView,
  prompt = 'Review the change.',
): DispatchRequest {
  return {
    operation: channel.operation,
    configuredRoute: channel.route,
    callerProvider: null,
    profiles: channel.profiles,
    bound: bindRequest(view, { operation: channel.operation, prompt }),
    ...(channel.operation === 'qa' ? { guard: workspace().guard } : {}),
  };
}

type Received = ReturnType<typeof receiver>;

// The released files reach every channel that ran, complete and byte for byte, and nothing else.
function assertComplete(h: Received, pair: Pair) {
  for (const call of h.cliCalls) {
    const expected: Record<string, string> = {};
    for (const side of ['base', 'candidate'] as const)
      for (const [path, text] of Object.entries(pair.released[side]))
        expected[`${side}/${path}`] = text;
    const { 'changes.txt': changes, ...files } = call.files;
    assert.deepEqual(files, expected, `${call.channel} checkout`);
    for (const omission of pair.omissions)
      assert.ok(changes!.includes(omission), `${call.channel}: ${omission}`);
  }
  const results = h.toolResults();
  if (results.length > 0) {
    for (const side of ['base', 'candidate'] as const)
      for (const text of Object.values(pair.released[side]))
        assert.ok(results.includes(numbered(text)), `API answer for ${JSON.stringify(text)}`);
    const changeList = results.find((result) => result.startsWith('view '))!;
    for (const omission of pair.omissions)
      assert.ok(changeList.includes(omission), `API: ${omission}`);
  }
}

function assertAbsent(h: Received, absent: readonly string[]) {
  const everything = h.everything();
  for (const text of absent) assert.ok(!everything.includes(text), `leaked: ${text}`);
}

for (const channel of CHANNELS) {
  for (const [refused, twin] of [SECRET_PAIR, BLOCKED_PAIR]) {
    test(`claim 5, ${channel.name}: ${refused.name} is withheld; ${twin.name} delivers the complete view`, async () => {
      for (const pair of [refused, twin]) {
        const view = await viewOf(pair.candidate);
        assert.deepEqual(
          view.omissions.map((omission) => `${omission.item} (${omission.reason})`).sort(),
          [...pair.omissions].sort(),
        );
        const h = receiver(view, channel.script);
        const result = await h.run(requestFor(channel, view));
        assert.equal(result.status, 'finished', pair.name);
        assert.equal(result.binding.viewSha256, view.sha256);
        for (const attempt of result.attempts) assert.equal(attempt.viewSha256, view.sha256);
        assertComplete(h, pair);
        assertAbsent(h, pair.absent);
      }
    });
  }

  test(`claim 5, ${channel.name}: an embedded raw diff is refused before any call; the twin is sent`, async () => {
    const view = await viewOf(SECRET_PAIR[1].candidate);
    const diff = [
      'Please check this:',
      'diff --git a/.env b/.env',
      '--- a/.env',
      '+++ b/.env',
      '@@ -1 +1 @@',
      `-${CHANGED_PASSWORD}`,
    ].join('\n');
    for (const prompt of [
      diff,
      `Look at this hunk:\n  @@ -3,2 +3,4 @@ section\n`,
      `Attached:\n> --- a/src/app.ts`,
    ])
      assert.throws(
        () => bindRequest(view, { operation: channel.operation, prompt }),
        (error: unknown) => error instanceof RouterRefusal && error.code === 'request_refused',
      );
    assert.throws(
      () =>
        bindRequest(view, {
          operation: channel.operation,
          prompt: 'Review.',
          attachments: [{ name: 'contract.md', text: diff }],
        }),
      (error: unknown) => error instanceof RouterRefusal && error.code === 'request_refused',
    );
    // Content of a withheld file pasted into the request is refused as well.
    assert.throws(
      () =>
        bindRequest(view, {
          operation: channel.operation,
          prompt: 'The value is invented-base-password-value.',
        }),
      (error: unknown) => error instanceof RouterRefusal && error.code === 'request_refused',
    );
    const h = receiver(view, channel.script);
    const result = await h.run(
      requestFor(channel, view, 'Review the change described in the view.'),
    );
    assert.equal(result.status, 'finished');
    assert.ok(h.everything().includes('Review the change described in the view.'));
  });

  test(`claim 5, ${channel.name}: no bound view, a copied binding or another view means no transmission; the bound twin is sent`, async () => {
    const view = await viewOf(SECRET_PAIR[1].candidate);
    const other = await viewOf(BLOCKED_PAIR[1].candidate);
    const h = receiver(view, channel.script);
    const proper = requestFor(channel, view);
    const unbound: Partial<DispatchRequest>[] = [
      { bound: undefined as never },
      { bound: { ...proper.bound } },
      { bound: JSON.parse(JSON.stringify(proper.bound)) as never },
      { expectedViewSha256: other.sha256 },
      {
        bound: bindRequest(view, {
          operation: channel.operation === 'role' ? 'review' : 'role',
          prompt: 'x',
        }),
      },
    ];
    for (const change of unbound)
      await assert.rejects(
        h.run({ ...proper, ...change }),
        (error: unknown) => error instanceof RouterRefusal,
      );
    assert.equal(h.apiRequests.length + h.launches.length + h.probes.length, 0);
    const result = await h.run({ ...proper, expectedViewSha256: view.sha256 });
    assert.equal(result.status, 'finished');
    assert.ok(h.apiRequests.length + h.launches.length > 0);
  });

  test(`claim 5, ${channel.name}: a request naming a released path that a withheld file also holds is sent; a line only the withheld file holds is refused before any call`, async () => {
    const view = await viewOf(PATH_IN_WITHHELD);
    assert.ok(view.omissions.some((omission) => omission.item === `candidate:${WITHHELD_TEST}`));
    const twin = receiver(view, channel.script);
    assert.throws(
      () =>
        bindRequest(view, {
          operation: channel.operation,
          prompt: `Check ${RELEASED_SOURCE}; the test says ${WITHHELD_ONLY_LINE}`,
        }),
      (error: unknown) => error instanceof RouterRefusal && error.code === 'request_refused',
    );
    assert.equal(twin.apiRequests.length + twin.launches.length + twin.probes.length, 0);
    const prompt = `Review ${RELEASED_SOURCE} and its test ${WITHHELD_TEST}.`;
    const result = await twin.run(requestFor(channel, view, prompt));
    assert.equal(result.status, 'finished');
    const everything = twin.everything();
    assert.ok(everything.includes(prompt));
    for (const text of [SECRET, WITHHELD_ONLY_LINE])
      assert.ok(!everything.includes(text), `leaked: ${text}`);
  });

  if (!channel.cli) continue;

  test(`claim 5, ${channel.name}: a checkout changed during the call voids the answer and stops; the unchanged twin completes`, async () => {
    const view = await viewOf(SECRET_PAIR[1].candidate);
    // The read-only modes already stop a plain write; these changes come from a process that
    // first makes the place writable again, as another process of the same user could.
    for (const change of [
      (checkout: string) => {
        chmodSync(checkout, 0o755);
        writeFileSync(join(checkout, 'planted.txt'), 'planted');
      },
      (checkout: string) => {
        chmodSync(join(checkout, 'candidate', 'README.md'), 0o644);
        writeFileSync(join(checkout, 'candidate', 'README.md'), '# changed\n');
      },
    ]) {
      const h = receiver(view, { ...channel.script, duringInference: change });
      const result = await h.run(requestFor(channel, view));
      assert.equal(result.status, 'stopped');
      assert.equal(result.outcome, 'invalid_response');
      assert.match(result.attempts.at(-1)!.detail ?? '', /checkout changed/u);
      assert.equal(h.cliCalls.length, 1, 'no fallback after a changed checkout');
    }
    const twin = receiver(view, channel.script);
    assert.equal((await twin.run(requestFor(channel, view))).status, 'finished');
  });

  test(`claim 5, ${channel.name}: a failed or missing profile probe blocks every CLI start; a passing probe permits it`, async () => {
    const view = await viewOf(SECRET_PAIR[1].candidate);
    for (const probe of [
      async () => false,
      async () => {
        throw new Error('probe broke');
      },
    ]) {
      const h = receiver(view, { ...channel.script, probe });
      const result = await h.run(requestFor(channel, view));
      assert.equal(result.status, 'stopped');
      assert.equal(result.cause, 'probe_failed');
      assert.equal(h.launches.length, 0);
      assert.equal(h.cliCalls.length, 0);
    }
    const twin = receiver(view, channel.script);
    assert.equal((await twin.run(requestFor(channel, view))).status, 'finished');
    assert.ok(twin.probes.length >= 1);
    assert.ok(twin.launches.length > 0);
  });
}

// ---- One read profile for every client (REQ-CLIENT-009) and the router's own API instructions ----

test('a narrowed read profile narrows the API functions and the Claude tools alike, and refuses the Codex CLI', async () => {
  const view = await viewOf(SECRET_PAIR[1].candidate);
  const narrowed = {
    ...config.security,
    readProfile: { denyPaths: [], allowedTools: ['read'] },
  };
  const api = receiver(view, { api: ['complete'], security: narrowed });
  assert.equal((await api.run(requestFor(CHANNELS[0]!, view))).status, 'finished');
  const create = api.apiRequests.find((request) => request.url.endsWith('/responses'))!;
  const sent = create.body as { tools: { name: string }[] };
  assert.deepEqual(
    sent.tools.map((tool) => tool.name),
    ['read_file', 'read_diff'],
  );
  const claude = receiver(view, { claudeApi: ['complete'], security: narrowed });
  assert.equal((await claude.run(requestFor(CHANNELS[2]!, view))).status, 'finished');
  const args = claude.cliCalls[0]!.args;
  assert.equal(args[args.indexOf('--tools') + 1], 'Read');
  const codex = receiver(view, { codex: ['complete'], security: narrowed });
  const refused = await codex.run(requestFor(CHANNELS[1]!, view));
  assert.equal(refused.outcome, 'invalid_response');
  assert.equal(codex.cliCalls.length, 0);
});

test('the first API response request gets the router instructions and exactly the bound text, nothing else', async () => {
  const view = await viewOf(SECRET_PAIR[1].candidate);
  const h = receiver(view, { api: ['complete'] });
  const request = requestFor(CHANNELS[0]!, view);
  await h.run(request);
  const create = h.apiRequests.find((item) => item.url.endsWith('/responses'))!;
  const body = create.body as { instructions: string; input: unknown[] };
  assert.equal(body.instructions, INSTRUCTIONS);
  assert.deepEqual(body.input, [{ type: 'message', role: 'user', content: request.bound.text }]);
});

// ---- Protective review round 1 ----

test('content below a withheld directory or a secret-like name is refused in a request; allowed text is sent', async () => {
  const below = 'only-below-an-excluded-directory-0001';
  const metadata = 'only-in-git-metadata-below-a-folder-02';
  const named = 'only-below-a-secret-like-name-0003';
  const objects = memoryObjects();
  const view = await buildView({
    objects,
    base: objects.commit({ 'a.txt': 'a\n' }),
    candidate: objects.commit({
      'a.txt': 'b\n',
      'private/deep/notes.txt': `${below}\n`,
      'vendor/.git/config': `${metadata}\n`,
      [`${['sk', 'x'.repeat(20)].join('-')}/file.txt`]: `${named}\n`,
    }),
    security: { ...config.security, exclude: ['private'] },
  });
  for (const text of [below, metadata, named])
    assert.throws(
      () => bindRequest(view, { operation: 'review', prompt: `Look at ${text}.` }),
      (error: unknown) => error instanceof RouterRefusal && error.code === 'request_refused',
      text,
    );
  assert.equal(
    bindRequest(view, { operation: 'review', prompt: 'Look at a.txt.' }).operation,
    'review',
  );
});

test('a view built under other exclusion or secret patterns than the configuration is never sent; the matching twin is', async () => {
  const objects = memoryObjects();
  const input = {
    objects,
    base: objects.commit({ 'a.txt': 'a\n' }),
    candidate: objects.commit({
      'a.txt': 'b\n',
      'private/x.txt': 'withheld under the configuration\n',
    }),
  };
  const configured = {
    ...config.security,
    exclude: ['private'],
    secretPatterns: ['EXAMPLE_TOKEN_[0-9]{8}'],
  };
  const loose = await buildView({ ...input, security: config.security });
  const h = receiver(loose, { api: ['complete'], security: configured });
  await assert.rejects(
    h.run(requestFor(CHANNELS[0]!, loose)),
    (error: unknown) => error instanceof RouterRefusal && error.code === 'view_unbound',
  );
  assert.equal(h.apiRequests.length, 0);
  const strict = await buildView({ ...input, security: configured });
  const twin = receiver(strict, { api: ['complete'], security: configured });
  assert.equal((await twin.run(requestFor(CHANNELS[0]!, strict))).status, 'finished');
  assert.ok(!twin.everything().includes('withheld under the configuration'));
});

// ---- Review round 1 ----

test('a profile endpoint the API adapter does not send to refuses before any call; the matching endpoint runs', async () => {
  const view = await viewOf(SECRET_PAIR[1].candidate);
  for (const [endpoint, allowed] of [
    ['https://other.example.com/v1', false],
    ['https://api.openai.com/v1/', true],
  ] as const) {
    const h = receiver(view, { api: ['complete'] });
    const request = {
      ...requestFor(CHANNELS[0]!, view),
      profiles: [{ ...openaiPrimary, endpoint }],
    };
    if (allowed) assert.equal((await h.run(request)).status, 'finished');
    else {
      await assert.rejects(
        h.run(request),
        (error: unknown) => error instanceof RouterRefusal && error.code === 'endpoint_mismatch',
      );
      assert.equal(h.apiRequests.length, 0);
    }
  }
  const claude = receiver(view, { claudeApi: ['complete'] });
  await assert.rejects(
    claude.run({
      ...requestFor(CHANNELS[2]!, view),
      profiles: [{ ...anthropicPrimary, endpoint: 'https://proxy.example.com' }],
    }),
    (error: unknown) => error instanceof RouterRefusal && error.code === 'endpoint_mismatch',
  );
  assert.equal(claude.launches.length, 0);
});

test('a raw diff behind a line prefix or another line terminator is refused; prose about diffs passes', async () => {
  const view = await viewOf(SECRET_PAIR[1].candidate);
  for (const prompt of [
    'NOTE:diff --git a/x b/x\nNOTE:--- a/x\nNOTE:+++ b/x\nNOTE:@@ -1 +1 @@',
    'Header\r@@ -1,2 +1,3 @@\rbody',
    'Header diff --git a/x b/x',
    '12: index 0123456..89abcde 100644',
    '| --- a/src/app.ts |',
    'Xindex 0123456..89abcde 100644',
    'X--- a/x',
    'X+++ b/x',
  ])
    assert.throws(
      () => bindRequest(view, { operation: 'review', prompt }),
      (error: unknown) => error instanceof RouterRefusal && error.code === 'request_refused',
      JSON.stringify(prompt),
    );
  assert.equal(
    bindRequest(view, { operation: 'review', prompt: 'Explain the hunks of the diff in the view.' })
      .operation,
    'review',
  );
});

test('patterns changed while a view is built neither change the view nor its recorded rules', async () => {
  const objects = memoryObjects();
  const base = objects.commit({ 'a.txt': 'a\n' });
  const candidate = objects.commit({
    'a.txt': 'b\n',
    'private/x.txt': 'released under the first rules\n',
  });
  const security = { ...config.security, exclude: [] as string[] };
  const changing = {
    read: async (id: string) => {
      if (!security.exclude.includes('private')) security.exclude.push('private');
      return objects.read(id);
    },
  };
  const view = await buildView({ objects: changing, base, candidate, security: { ...security } });
  assert.ok(view.files.candidate.some((file) => file.path === 'private/x.txt'));
  const strict = { ...config.security, exclude: ['private'] };
  const h = receiver(view, { api: ['complete'], security: strict });
  await assert.rejects(
    h.run(requestFor(CHANNELS[0]!, view)),
    (error: unknown) => error instanceof RouterRefusal && error.code === 'view_unbound',
  );
  assert.equal(h.apiRequests.length, 0);
});
