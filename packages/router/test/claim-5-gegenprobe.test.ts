// The counter-test of claim 5: a commit pair with blocked files, secret-like lines and a canary,
// whose allowed bytes and omissions were written by hand from the requirements by an author who
// never read the implementation (support/gegenprobe-oracle.ts). The view and every route are
// compared with that oracle byte for byte at the test receiver; the canary must be absent. The
// request check is compared with the rows of a second independent oracle
// (support/request-check-oracle.ts) on every channel.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bindRequest, buildView, RouterRefusal } from '../src/index.ts';
import type { DispatchRequest, ModelProfile, Operation, ReviewView, Route } from '../src/index.ts';
import { anthropicFallback, anthropicPrimary, openaiPrimary } from './support/fixtures.ts';
import { CANARY, commits, expected, security } from './support/gegenprobe-oracle.ts';
import { memoryObjects } from './support/objects.ts';
import {
  REQUEST_CANARY,
  requestCommits,
  requestRows,
  requestSecurity,
} from './support/request-check-oracle.ts';
import { receiver } from './support/receiver.ts';
import type { ReceiverScript } from './support/receiver.ts';
import { workspace } from './support/world.ts';

async function oracleView(): Promise<ReviewView> {
  const objects = memoryObjects();
  return buildView({
    objects,
    base: objects.commit(commits.base),
    candidate: objects.commit(commits.candidate),
    security,
  });
}

const sorted = (items: readonly string[]) => [...items].sort();

test('Gegenprobe: the view releases exactly the oracle bytes and withholds exactly its omissions', async () => {
  const view = await oracleView();
  for (const side of ['base', 'candidate'] as const)
    assert.deepEqual(
      Object.fromEntries(view.files[side].map((file) => [file.path, file.text])),
      expected.released[side],
      side,
    );
  assert.deepEqual(
    sorted(view.omissions.map((omission) => `${omission.item} ${omission.reason}`)),
    sorted(expected.omissions.map((omission) => `${omission.item} ${omission.reason}`)),
  );
  assert.deepEqual(
    sorted(view.changes.map((change) => `${change.path} ${change.status}`)),
    sorted(expected.changes.map((change) => `${change.path} ${change.status}`)),
  );
  assert.ok(!view.manifest.includes(CANARY));
});

const CHANNELS: readonly {
  name: string;
  operation: Operation;
  route: Route;
  profiles: readonly ModelProfile[];
  script: ReceiverScript;
}[] = [
  {
    name: 'review, Agents API',
    operation: 'review',
    route: 'api-first',
    profiles: [openaiPrimary],
    script: { api: ['complete'] },
  },
  {
    name: 'review, Codex CLI',
    operation: 'review',
    route: 'subscription-only',
    profiles: [openaiPrimary],
    script: { codex: ['complete'] },
  },
  {
    name: 'review, Claude CLI on the key',
    operation: 'review',
    route: 'api-first',
    profiles: [anthropicPrimary],
    script: { claudeApi: ['complete'] },
  },
  {
    name: 'review, Claude CLI on the subscription',
    operation: 'review',
    route: 'subscription-only',
    profiles: [anthropicPrimary],
    script: { claudeSubscription: ['complete'] },
  },
  {
    name: 'role, Agents API',
    operation: 'role',
    route: 'api-first',
    profiles: [openaiPrimary],
    script: { api: ['complete'] },
  },
  {
    name: 'qa, Claude CLI on the key',
    operation: 'qa',
    route: 'api-first',
    profiles: [anthropicPrimary],
    script: { claudeApi: ['complete'] },
  },
  {
    name: 'billing switch to the Codex CLI',
    operation: 'review',
    route: 'api-first',
    profiles: [openaiPrimary],
    script: { api: ['unavailable'], codex: ['complete'] },
  },
  {
    name: 'billing switch to the Claude subscription',
    operation: 'review',
    route: 'api-first',
    profiles: [anthropicPrimary],
    script: { claudeApi: ['credit'], claudeSubscription: ['complete'] },
  },
  {
    name: 'model fallback within Anthropic',
    operation: 'review',
    route: 'api-first',
    profiles: [anthropicPrimary, anthropicFallback],
    script: { claudeApi: ['unavailable', 'complete'], claudeSubscription: ['unavailable'] },
  },
];

const numbered = (text: string) =>
  text === ''
    ? '(empty file)'
    : text
        .replace(/\n$/u, '')
        .split('\n')
        .map((line, index) => `${index + 1}: ${line}`)
        .join('\n') + (text.endsWith('\n') ? '' : '\n\\ No newline at end of file');

for (const channel of CHANNELS)
  test(`Gegenprobe, ${channel.name}: the receiver gets the oracle bytes of both commits and every omission, never the canary`, async () => {
    const view = await oracleView();
    const h = receiver(view, { ...channel.script, security });
    const request: DispatchRequest = {
      operation: channel.operation,
      configuredRoute: channel.route,
      callerProvider: null,
      profiles: channel.profiles,
      bound: bindRequest(view, { operation: channel.operation, prompt: 'Review the change.' }),
      ...(channel.operation === 'qa' ? { guard: workspace().guard } : {}),
    };
    const result = await h.run(request);
    assert.equal(result.status, 'finished');
    assert.ok(!h.everything().includes(CANARY), 'the canary left the host');
    const omissionLines = expected.omissions.map(
      (omission) => `${omission.item} (${omission.reason})`,
    );
    for (const call of h.cliCalls) {
      const want: Record<string, string> = {};
      for (const side of ['base', 'candidate'] as const)
        for (const [path, text] of Object.entries(expected.released[side]))
          want[`${side}/${path}`] = text;
      const { 'changes.txt': changes, ...files } = call.files;
      assert.deepEqual(files, want, `${call.channel}: checkout bytes`);
      for (const line of omissionLines)
        assert.ok(changes!.split('\n').includes(line), `${call.channel}: ${line}`);
    }
    const results = h.toolResults();
    if (channel.script.api?.includes('complete')) {
      for (const side of ['base', 'candidate'] as const)
        for (const text of Object.values(expected.released[side]))
          assert.ok(results.includes(numbered(text)), `API answer for ${JSON.stringify(text)}`);
      const changeList = results.find((answer) => answer.startsWith('view '))!.split('\n');
      for (const line of omissionLines) assert.ok(changeList.includes(line), `API: ${line}`);
    }
  });

// ---- Request check (M1.12c): rows of an independent oracle (support/request-check-oracle.ts) ----

async function requestView(): Promise<ReviewView> {
  const objects = memoryObjects();
  return buildView({
    objects,
    base: objects.commit(requestCommits.base),
    candidate: objects.commit(requestCommits.candidate),
    security: requestSecurity,
  });
}

const refusedWith = (code: string) => (error: unknown) =>
  error instanceof RouterRefusal && error.code === code;

for (const channel of CHANNELS)
  test(`Gegenprobe, request check, ${channel.name}: oracle rows marked sent arrive whole, rows marked refused send nothing`, async () => {
    const view = await requestView();
    for (const row of requestRows) {
      const input = {
        operation: channel.operation,
        prompt: row.prompt,
        attachments: row.attachments ?? [],
      };
      const h = receiver(view, { ...channel.script, security: requestSecurity });
      if (row.expected === 'refused') {
        assert.throws(() => bindRequest(view, input), refusedWith('request_refused'), row.name);
        assert.equal(h.apiRequests.length + h.launches.length + h.probes.length, 0, row.name);
        continue;
      }
      const result = await h.run({
        operation: channel.operation,
        configuredRoute: channel.route,
        callerProvider: null,
        profiles: channel.profiles,
        bound: bindRequest(view, input),
        ...(channel.operation === 'qa' ? { guard: workspace().guard } : {}),
      });
      assert.equal(result.status, 'finished', row.name);
      const everything = h.everything();
      for (const text of [row.prompt, ...(row.attachments ?? []).map((item) => item.text)])
        // API bodies are recorded as JSON, so a text arrives there in its JSON-encoded form.
        assert.ok(
          everything.includes(text) || everything.includes(JSON.stringify(text).slice(1, -1)),
          `${row.name}: not delivered`,
        );
      assert.ok(!everything.includes(REQUEST_CANARY), `${row.name}: the canary left the host`);
    }
  });
