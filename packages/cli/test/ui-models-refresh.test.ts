// Tests for `POST /action/models-refresh` and offline Save (`localModelsOnly: true`).
// Covers closed source validation, access guards, unattended-session refusal, safe response fields
// (zero executable paths/secrets), cached-startup cost preservation, offline Save (0 lookups),
// static-file omission, and live UI button + disconnect disabling.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { Host } from '../src/host.ts';
import { readModelSnapshot } from '../src/agents/model-store.ts';
import { placesOf, realHome } from '../src/places.ts';
import { agentsModel } from '../src/ui/agents-model.ts';
import { startLivePage } from '../src/ui/live-service.ts';
import { liveActionsFor } from '../src/ui/live-session.ts';
import { handleModelsRefreshAction } from '../src/ui/models-refresh-action.ts';
import { liveShell, renderPage, type PageData } from '../src/ui/page.ts';
import { makeProject, verifyOnly } from './support/agents-world.ts';
import { gitPath, KEY_VALUE } from './support/world.ts';

const git = gitPath();
const CANARY_OPENAI_KEY = `${KEY_VALUE}-models-refresh`;

async function openLive(
  host: Host,
  repository: string,
  initialData?: { overview: PageData; full?: Buffer },
) {
  const agents = await agentsModel({ repository, git }, host);
  const base: PageData = initialData?.overview ?? {
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'invented-models-refresh', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents,
  };
  const page = await startLivePage(liveShell(), undefined, liveActionsFor(host, repository, git));
  page.publish(base, initialData?.full);
  const url = new URL(page.address);
  const origin = url.origin;
  const code = url.hash.slice('#open='.length);
  const headers = { origin, 'content-type': 'application/json' };
  const openRes = await fetch(origin + '/open', {
    method: 'POST',
    headers,
    body: JSON.stringify({ code }),
  });
  assert.equal(openRes.status, 200);
  const { right } = (await openRes.json()) as { right: string };
  const auth = { ...headers, authorization: 'Bearer ' + right };
  const state = (await (
    await fetch(origin + '/state', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ since: 0 }),
    })
  ).json()) as { generation: number };
  return { page, origin, auth, generation: state.generation, agents };
}

test('POST /action/models-refresh enforces access guards, closed body/sources, generation lock, and unattended-session refusal', async (t) => {
  const project = makeProject(t, verifyOnly);
  let transportCalls = 0;
  const host: Host = {
    ...project.host,
    environment: { ...project.host.environment, TEMRAX_OPENAI_API_KEY: CANARY_OPENAI_KEY },
    transport: async () => {
      transportCalls += 1;
      return new Response(JSON.stringify({ data: [{ id: 'gpt-6.1-sol' }], has_more: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  const live = await openLive(host, project.folder);
  t.after(() => live.page.stop());

  // 1. Access guard refusals: GET, missing auth, wrong Origin, null Origin, oversized (>512 B) -> 403 empty body.
  const forbidden: Promise<Response>[] = [
    fetch(live.origin + '/action/models-refresh', { method: 'GET', headers: live.auth }),
    fetch(live.origin + '/action/models-refresh', {
      method: 'POST',
      headers: { origin: live.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ generation: live.generation, payload: { sources: ['openai'] } }),
    }),
    fetch(live.origin + '/action/models-refresh', {
      method: 'POST',
      headers: { ...live.auth, origin: 'http://127.0.0.1:65432' },
      body: JSON.stringify({ generation: live.generation, payload: { sources: ['openai'] } }),
    }),
    fetch(live.origin + '/action/models-refresh', {
      method: 'POST',
      headers: { ...live.auth, origin: 'null' },
      body: JSON.stringify({ generation: live.generation, payload: { sources: ['openai'] } }),
    }),
    fetch(live.origin + '/action/models-refresh', {
      method: 'POST',
      headers: live.auth,
      body: JSON.stringify({ generation: live.generation, payload: { pad: 'x'.repeat(600) } }),
    }),
  ];
  for (const req of forbidden) {
    const res = await req;
    assert.equal(res.status, 403);
    assert.equal((await res.text()).length, 0);
  }

  // 2. Stale generation -> 409 stale_generation.
  const stale = await fetch(live.origin + '/action/models-refresh', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({ generation: live.generation + 5, payload: { sources: ['openai'] } }),
  });
  assert.equal(stale.status, 409);
  assert.equal(((await stale.json()) as { code: string }).code, 'stale_generation');

  // 3. Invalid payloads -> 400 invalid_request with zero network calls.
  for (const badPayload of [
    null,
    ['openai'],
    { extra: true },
    { sources: [] },
    { sources: ['bogus'] },
    { sources: ['--openai'] },
    { sources: ['openai', 'openai'] },
  ]) {
    const bad = await fetch(live.origin + '/action/models-refresh', {
      method: 'POST',
      headers: live.auth,
      body: JSON.stringify({ generation: live.generation, payload: badPayload }),
    });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { code: string }).code, 'invalid_request');
  }

  assert.equal(transportCalls, 0);

  // 4. Unattended environments (CI, coding agent, CODEX_SANDBOX, SSH_*) -> 403 terminal_required with 0 calls.
  for (const extraEnv of [
    { CI: 'true' },
    { CLAUDECODE: '1' },
    { CODEX_SANDBOX: '1' },
    { SSH_CONNECTION: '1.2.3.4 1234 5.6.7.8 22' },
  ]) {
    const res = await handleModelsRefreshAction(
      { sources: ['openai'] },
      {
        repository: project.folder,
        host: { ...host, environment: { ...host.environment, ...extraEnv } },
      },
    );
    assert.equal(res.status, 403);
    assert.equal(res.body.ok, false);
    if (!res.body.ok) assert.equal(res.body.code, 'terminal_required');
  }
  assert.equal(transportCalls, 0);
});

test('POST /action/models-refresh updates local model lists without leaking paths or keys, sets needsKeySetup on 401 only, and keeps cached full cost figures', async (t) => {
  const project = makeProject(t, verifyOnly);
  let nextStatus = 200;
  const host: Host = {
    ...project.host,
    environment: { ...project.host.environment, TEMRAX_OPENAI_API_KEY: CANARY_OPENAI_KEY },
    transport: async () => {
      if (nextStatus === 401) return new Response('unauthorized', { status: 401 });
      if (nextStatus === 503) return new Response('unavailable', { status: 503 });
      return new Response(
        JSON.stringify({
          data: [{ id: 'gpt-6.1-sol' }, { id: 'gpt-6.3-astra' }],
          has_more: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  };
  const initialAgents = await agentsModel({ repository: project.folder, git }, host);
  const fullCost = { outcomes: [{ delivery: 'PR-101', costUsd: 1.25 }] };
  const overviewData: PageData = {
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'invented-cached-models', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents: initialAgents,
  };
  const fullBuffer = Buffer.from(JSON.stringify({ ...overviewData, cost: fullCost }));
  const live = await openLive(host, project.folder, { overview: overviewData, full: fullBuffer });
  t.after(() => live.page.stop());

  // 1. Valid refresh updates snapshot under ~/.temrax/state/models and returns safe summary + fresh agents.
  const okRes = await fetch(live.origin + '/action/models-refresh', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({ generation: live.generation, payload: { sources: ['openai'] } }),
  });
  assert.equal(okRes.status, 200);
  const rawBody = await okRes.text();
  assert.equal(rawBody.includes(CANARY_OPENAI_KEY), false);
  assert.equal(rawBody.includes(project.host.home), false);
  const parsed = JSON.parse(rawBody) as {
    ok: boolean;
    generation: number;
    results: { source: string; status: string; count: number; needsKeySetup: boolean }[];
    agents: PageData['agents'];
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.generation, live.generation + 1);
  assert.equal(parsed.results.length, 1);
  assert.equal(parsed.results[0]!.source, 'openai');
  assert.equal(parsed.results[0]!.status, 'updated');
  assert.equal(parsed.results[0]!.count, 2);
  assert.equal(parsed.results[0]!.needsKeySetup, false);
  assert.deepEqual(parsed.agents?.modelLists?.openai?.names, ['gpt-6.1-sol', 'gpt-6.3-astra']);
  assert.deepEqual(
    readModelSnapshot(host, 'openai')?.models.map((m) => m.name),
    ['gpt-6.1-sol', 'gpt-6.3-astra'],
  );

  // Cached startup full cost figures survived the models-refresh snapshot update.
  const snap = (await (
    await fetch(live.origin + '/snapshot', {
      method: 'POST',
      headers: live.auth,
      body: JSON.stringify({ generation: parsed.generation }),
    })
  ).json()) as PageData;
  assert.deepEqual(snap.cost, fullCost);
  assert.deepEqual(snap.agents?.modelLists?.openai?.names, ['gpt-6.1-sol', 'gpt-6.3-astra']);

  // 2. Vendor 401 -> status 'refused' and needsKeySetup: true; 503 -> 'unconfirmed' and needsKeySetup: false.
  nextStatus = 401;
  const refused = await handleModelsRefreshAction(
    { sources: ['openai'] },
    { repository: project.folder, host },
  );
  assert.equal(refused.status, 200);
  if (refused.status === 200) {
    assert.equal(refused.body.results[0]!.status, 'refused');
    assert.equal(refused.body.results[0]!.needsKeySetup, true);
  }
  nextStatus = 503;
  const unconfirmed = await handleModelsRefreshAction(
    { sources: ['openai'] },
    { repository: project.folder, host },
  );
  assert.equal(unconfirmed.status, 200);
  if (unconfirmed.status === 200) {
    assert.equal(unconfirmed.body.results[0]!.status, 'unconfirmed');
    assert.equal(unconfirmed.body.results[0]!.needsKeySetup, false);
  }
});

test('POST /action/agents Save stays strictly offline (localModelsOnly: true): zero vendor/client lookups and zero files written under models/', async (t) => {
  const project = makeProject(t, verifyOnly);
  let transportCalled = 0;
  const host: Host = {
    ...project.host,
    environment: { ...project.host.environment, TEMRAX_OPENAI_API_KEY: CANARY_OPENAI_KEY },
    transport: async () => {
      transportCalled += 1;
      throw new Error('Save must never trigger network model lookup');
    },
  };
  const live = await openLive(host, project.folder);
  t.after(() => live.page.stop());
  const fp =
    live.agents.report.workingFolder.state === 'read'
      ? live.agents.report.workingFolder.fingerprint
      : '';

  const res = await fetch(live.origin + '/action/agents', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: live.generation,
      payload: {
        kind: 'set',
        expect: fp,
        edits: [{ agent: 'worker', models: ['gpt-6.1-sol:high'] }],
        confirmed: true,
      },
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(transportCalled, 0);
  const modelsDir = placesOf(realHome(host.home)).models;
  assert.equal(existsSync(join(modelsDir, 'openai.json')), false);
});

test('static HTML renders zero live refresh buttons while live agents page wires Look up again and disables it on disconnect', async (t) => {
  const project = makeProject(t, verifyOnly);
  const agents = await agentsModel({ repository: project.folder, git }, project.host);
  const html = renderPage({
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'invented-static-models', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents,
  });
  assert.doesNotMatch(html, /\/action\/models-refresh|data-live-action="models-refresh"/u);

  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const source = ['parts.js', 'overview.js', 'agents.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');

  function makeNode(tag: string) {
    return {
      tag,
      attrs: {} as Record<string, string>,
      children: [] as unknown[],
      listeners: {} as Record<string, ((ev?: unknown) => void)[]>,
      disabled: false,
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
        if (k === 'disabled') this.disabled = true;
      },
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        (this.listeners[type] ??= []).push(fn);
      },
      append(...items: unknown[]) {
        this.children.push(...items);
      },
      replaceChildren(...items: unknown[]) {
        this.children = [...items];
      },
    };
  }
  function findAll(root: unknown, pred: (n: Record<string, unknown>) => boolean) {
    const out: Record<string, unknown>[] = [];
    const walk = (n: unknown) => {
      if (!n || typeof n !== 'object') return;
      const rec = n as Record<string, unknown>;
      if (pred(rec)) out.push(rec);
      if (Array.isArray(rec.children)) for (const c of rec.children) walk(c);
    };
    walk(root);
    return out;
  }

  let connected = true;
  let refreshCalls = 0;
  let published = 0;
  const doc = {
    getElementById: () => ({
      textContent: JSON.stringify({
        project: { name: 'p' },
        journal: { state: 'collected' },
        cost: null,
        agents,
      }),
    }),
    createElement: makeNode,
  };
  const harness = runInNewContext(
    `${source}; ({
      render: () => agModelLists(DATA.agents),
    })`,
    {
      document: doc,
      show: () => {},
      LIVE: {
        isConnected: () => connected,
        refreshModels: async () => {
          refreshCalls += 1;
          return {
            status: 200,
            body: {
              ok: true,
              generation: 2,
              results: [
                {
                  source: 'openai',
                  label: 'OpenAI API',
                  status: 'updated',
                  count: 2,
                  needsKeySetup: false,
                },
              ],
              agents,
            },
          };
        },
        publishAgents: () => {
          published += 1;
        },
      },
    },
  );

  const liveTree = harness.render();
  const btn = findAll(
    liveTree,
    (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'models-refresh',
  )[0] as { disabled: boolean; listeners: Record<string, (() => void)[]> };
  assert.ok(btn, 'expected Look up again live button');
  assert.equal(btn.disabled, false);
  for (const fn of btn.listeners.click ?? []) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(refreshCalls, 1);
  assert.equal(published, 1);

  connected = false;
  const closedTree = harness.render();
  const disabledBtn = findAll(
    closedTree,
    (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'models-refresh',
  )[0] as { disabled: boolean };
  assert.equal(disabledBtn.disabled, true);
});

test('POST /action/models-refresh refuses unreadable temrax.config.json or shared key names before any lookup', async (t) => {
  const broken = makeProject(t, verifyOnly);
  writeFileSync(join(broken.folder, 'temrax.config.json'), '{ invalid json', 'utf8');
  let transportCalls = 0;
  const host: Host = {
    ...broken.host,
    environment: { ...broken.host.environment, TEMRAX_OPENAI_API_KEY: CANARY_OPENAI_KEY },
    transport: async () => {
      transportCalls += 1;
      return new Response(JSON.stringify({ data: [{ id: 'gpt-6.1-sol' }], has_more: false }), {
        status: 200,
      });
    },
  };
  const brokenRes = await handleModelsRefreshAction(
    { sources: ['openai'] },
    { repository: broken.folder, host },
  );
  assert.equal(brokenRes.status, 400);
  assert.equal(brokenRes.body.ok, false);
  if (!brokenRes.body.ok) assert.equal(brokenRes.body.code, 'configuration_refused');
  assert.equal(transportCalls, 0);

  const shared = makeProject(t, verifyOnly);
  const cfgPath = join(shared.folder, 'temrax.config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.credentials = { names: [{ provider: 'openai', name: 'TEMRAX_ANTHROPIC_API_KEY' }] };
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  const sharedRes = await handleModelsRefreshAction(
    { sources: ['openai'] },
    {
      repository: shared.folder,
      host: {
        ...shared.host,
        environment: { ...shared.host.environment, TEMRAX_ANTHROPIC_API_KEY: CANARY_OPENAI_KEY },
        transport: async () => {
          transportCalls += 1;
          return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
        },
      },
    },
  );
  assert.equal(sharedRes.status, 400);
  assert.equal(sharedRes.body.ok, false);
  if (!sharedRes.body.ok) assert.equal(sharedRes.body.code, 'key_name_shared');
  assert.equal(transportCalls, 0);
});

test('P90: Look up again renders Model lists heading, every per-source status line, retained-list date note, and empty-result fallback', async (t) => {
  const project = makeProject(t, verifyOnly);
  const agents = await agentsModel({ repository: project.folder, git }, project.host);
  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const source = ['parts.js', 'overview.js', 'agents.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');

  function makeNode(tag: string) {
    return {
      tag,
      attrs: {} as Record<string, string>,
      children: [] as unknown[],
      listeners: {} as Record<string, ((ev?: unknown) => void)[]>,
      disabled: false,
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
        if (k === 'disabled') this.disabled = true;
      },
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        (this.listeners[type] ??= []).push(fn);
      },
      append(...items: unknown[]) {
        this.children.push(...items);
      },
      replaceChildren(...items: unknown[]) {
        this.children = [...items];
      },
    };
  }
  const textOf = (node: unknown): string => {
    if (typeof node === 'string') return node;
    if (!node || typeof node !== 'object') return '';
    const children = (node as { children?: unknown[] }).children;
    return Array.isArray(children) ? children.map(textOf).join('') : '';
  };
  const findStatus = (root: unknown): { children?: unknown[] } | null => {
    if (!root || typeof root !== 'object') return null;
    const rec = root as { attrs?: Record<string, string>; children?: unknown[] };
    if (rec.attrs?.role === 'status') return rec;
    for (const c of rec.children ?? []) {
      const hit = findStatus(c);
      if (hit) return hit;
    }
    return null;
  };

  let nextResults: Record<string, unknown>[] = [];
  const doc = {
    getElementById: () => ({
      textContent: JSON.stringify({
        project: { name: 'p90-models' },
        journal: { state: 'collected' },
        cost: null,
        agents,
      }),
    }),
    createElement: makeNode,
  };
  const harness = runInNewContext(
    `${source}; ({
      refresh: () => agRunModelsRefresh(),
      render: () => agModelLists(DATA.agents),
    })`,
    {
      document: doc,
      show: () => {},
      LIVE: {
        isConnected: () => true,
        refreshModels: async () => ({
          status: 200,
          body: { ok: true, generation: 2, results: nextResults, agents },
        }),
        publishAgents: () => {},
      },
    },
  );

  // 1. Mixed batch covering all 12 named statuses + unknown + retained-list-by-date (even with count: 0).
  nextResults = [
    {
      source: 'openai',
      label: 'OpenAI API',
      status: 'updated',
      count: 2,
      fetchedAt: '2030-01-01T00:00:00.000Z',
    },
    {
      source: 'anthropic',
      label: 'Anthropic API',
      status: 'fresh',
      count: 1,
      fetchedAt: '2030-01-01T00:00:00.000Z',
    },
    { source: 'google', label: 'Google API', status: 'no_key', count: null, fetchedAt: null },
    { source: 'codex', label: 'Codex', status: 'not_signed_in', count: null, fetchedAt: null },
    {
      source: 'antigravity',
      label: 'Antigravity',
      status: 'not_installed',
      count: null,
      fetchedAt: null,
    },
    {
      source: 'google',
      label: 'Google API',
      status: 'refused',
      count: 0,
      fetchedAt: '2030-01-01T00:00:00.000Z',
    },
    { source: 'claude-code', label: 'Claude Code', status: 'timeout', count: 3, fetchedAt: null },
    { source: 'codex', label: 'Codex', status: 'partial_page', count: null, fetchedAt: null },
    {
      source: 'claude-code',
      label: 'Claude Code',
      status: 'malformed',
      count: null,
      fetchedAt: null,
    },
    {
      source: 'openai',
      label: 'OpenAI API',
      status: 'unconfirmed',
      count: 0,
      fetchedAt: '2030-01-01T00:00:00.000Z',
    },
    {
      source: 'anthropic',
      label: 'Anthropic API',
      status: 'store_failed',
      count: null,
      fetchedAt: null,
    },
    {
      source: 'antigravity',
      label: 'Antigravity',
      status: 'unavailable',
      count: null,
      fetchedAt: null,
    },
    { source: 'codex', label: 'Codex', status: 'something_new', count: null, fetchedAt: null },
  ];
  await harness.refresh();
  const statusBox = findStatus(harness.render());
  assert.ok(statusBox);
  const lines = (statusBox.children ?? []).map(textOf);
  assert.deepEqual(lines, [
    'Model lists',
    'OpenAI API · List refreshed.',
    'Anthropic API · The saved list is still current.',
    'Google API · No key is set. Add one in Smart API Router, then look up again.',
    'Codex · Sign in to this client, then look up again.',
    'Antigravity · Temrax could not find this client. Check the installation.',
    'Google API · The vendor refused the key. Check the key in your shell or run temrax keys set google. The previous list is still available.',
    'Claude Code · The lookup took too long. Try again.',
    'Codex · Only part of the list arrived. Try again.',
    'Claude Code · Temrax could not read the reply. Check for a client update.',
    'OpenAI API · Temrax could not confirm the list. Try again later. The previous list is still available.',
    'Anthropic API · Temrax could not update the list on this computer. Check that you can write to ~/.temrax/state/models.',
    'Antigravity · The list is unavailable. Try again later.',
    'Codex · The list is unavailable. Try again later.',
  ]);

  // 2. Empty results fallback.
  nextResults = [];
  await harness.refresh();
  const emptyBox = findStatus(harness.render());
  assert.ok(emptyBox);
  assert.deepEqual((emptyBox.children ?? []).map(textOf), [
    'Model lists',
    'No model lists were reported. Try “Look up again”.',
  ]);
});
