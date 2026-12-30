// End-to-end live-HTTP and page-wiring tests for live configuration saves against the real local
// loopback service (`startLivePage` + `liveActionsFor`) on disposable projects. Zero live vendor calls.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { fingerprintOf } from '../src/agents/read.ts';
import { deliverySteps, type Applied } from '../src/agents/text.ts';
import { agentsModel } from '../src/ui/agents-model.ts';
import { startLivePage } from '../src/ui/live-service.ts';
import { liveActionsFor } from '../src/ui/live-session.ts';
import { liveShell, renderPage, type PageData } from '../src/ui/page.ts';
import { handleAgentSaveAction } from '../src/ui/save-action.ts';
import { makeProject, verifyOnly } from './support/agents-world.ts';
import { gitPath } from './support/world.ts';

const git = gitPath();

async function openLiveSession(project: ReturnType<typeof makeProject>) {
  const agents = await agentsModel({ repository: project.folder, git }, project.host);
  const initial: PageData = {
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'invented-live-c-project', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents,
  };
  const page = await startLivePage(
    liveShell(),
    undefined,
    liveActionsFor(project.host, project.folder, git),
  );
  page.publish(initial);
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
  const stateRes = await fetch(origin + '/state', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ since: 0 }),
  });
  assert.equal(stateRes.status, 200);
  const state = (await stateRes.json()) as { generation: number };
  return {
    page,
    origin,
    port: Number(url.port),
    right,
    auth,
    generation: state.generation,
    agents,
  };
}

test('/action/agents enforces origin, auth, closed fields, size limit, generation lock, and project isolation', async (t) => {
  const projectA = makeProject(t, verifyOnly);
  const projectB = makeProject(t, verifyOnly);
  const liveA = await openLiveSession(projectA);
  const liveB = await openLiveSession(projectB);
  t.after(async () => {
    await liveA.page.stop();
    await liveB.page.stop();
  });

  // Distinct ports & rights for two concurrent projects.
  assert.notEqual(liveA.port, liveB.port);
  assert.notEqual(liveA.right, liveB.right);

  const beforeA = readFileSync(join(projectA.folder, 'temrax.config.json'), 'utf8');
  const beforeB = readFileSync(join(projectB.folder, 'temrax.config.json'), 'utf8');
  const fpA =
    liveA.agents.report.workingFolder.state === 'read'
      ? liveA.agents.report.workingFolder.fingerprint
      : '';
  assert.match(fpA, /^[0-9a-f]{12}$/u);
  const validBody = {
    generation: liveA.generation,
    payload: { kind: 'set', expect: fpA, budget: 15 },
  };

  // GET /action/agents never writes.
  assert.equal(
    (await fetch(liveA.origin + '/action/agents', { method: 'GET', headers: liveA.auth })).status,
    403,
  );
  // Missing auth, wrong-port Origin, null Origin, cross-project right, unknown action,
  // path traversal, extra field, malformed JSON, and oversized body (>32 KiB) all get 403 empty body.
  const otherPortOrigin = `http://127.0.0.1:${liveB.port}`;
  const badCalls: Promise<Response>[] = [
    fetch(liveA.origin + '/action/agents', {
      method: 'POST',
      headers: { origin: liveA.origin, 'content-type': 'application/json' },
      body: JSON.stringify(validBody),
    }),
    fetch(liveA.origin + '/action/agents', {
      method: 'POST',
      headers: { ...liveA.auth, origin: otherPortOrigin },
      body: JSON.stringify(validBody),
    }),
    fetch(liveA.origin + '/action/agents', {
      method: 'POST',
      headers: { ...liveA.auth, origin: 'null' },
      body: JSON.stringify(validBody),
    }),
    fetch(liveB.origin + '/action/agents', {
      method: 'POST',
      headers: {
        origin: liveB.origin,
        'content-type': 'application/json',
        authorization: 'Bearer ' + liveA.right,
      },
      body: JSON.stringify(validBody),
    }),
    fetch(liveA.origin + '/action/exec', {
      method: 'POST',
      headers: liveA.auth,
      body: JSON.stringify(validBody),
    }),
    fetch(liveA.origin + '/action/../agents', {
      method: 'POST',
      headers: liveA.auth,
      body: JSON.stringify(validBody),
    }),
    fetch(liveA.origin + '/action/agents', {
      method: 'POST',
      headers: liveA.auth,
      body: JSON.stringify({ ...validBody, path: '/etc/passwd' }),
    }),
    fetch(liveA.origin + '/action/agents', {
      method: 'POST',
      headers: liveA.auth,
      body: '{broken',
    }),
    fetch(liveA.origin + '/action/agents', {
      method: 'POST',
      headers: liveA.auth,
      body: JSON.stringify({ generation: liveA.generation, payload: { pad: 'x'.repeat(40_000) } }),
    }),
  ];
  for (const call of badCalls) {
    const res = await call;
    assert.equal(res.status, 403);
    assert.equal((await res.text()).length, 0);
  }
  assert.equal(readFileSync(join(projectA.folder, 'temrax.config.json'), 'utf8'), beforeA);
  assert.equal(readFileSync(join(projectB.folder, 'temrax.config.json'), 'utf8'), beforeB);

  // Stale generation refuses with 409 stale_generation before touching disk.
  const staleRes = await fetch(liveA.origin + '/action/agents', {
    method: 'POST',
    headers: liveA.auth,
    body: JSON.stringify({ ...validBody, generation: liveA.generation + 99 }),
  });
  assert.equal(staleRes.status, 409);
  assert.equal(((await staleRes.json()) as { code: string }).code, 'stale_generation');
  assert.equal(readFileSync(join(projectA.folder, 'temrax.config.json'), 'utf8'), beforeA);

  // Service stays healthy: Tab 1 saves in Project A -> 200, bumps generation, Project B untouched.
  const savedRes = await fetch(liveA.origin + '/action/agents', {
    method: 'POST',
    headers: liveA.auth,
    body: JSON.stringify(validBody),
  });
  assert.equal(savedRes.status, 200);
  const saved = (await savedRes.json()) as {
    ok: boolean;
    generation: number;
    inEffect: boolean;
    delivery: string[];
    agents: PageData['agents'];
  };
  assert.equal(saved.ok, true);
  assert.equal(saved.generation, liveA.generation + 1);
  assert.equal(saved.inEffect, false);
  assert.ok(saved.delivery.some((line) => line.trim().startsWith('git add temrax.config.json')));
  assert.ok(saved.agents !== null && saved.agents !== undefined);
  assert.equal(readFileSync(join(projectB.folder, 'temrax.config.json'), 'utf8'), beforeB);

  // Tab 2 still holding old generation cannot overwrite Tab 1's save.
  const tab2Res = await fetch(liveA.origin + '/action/agents', {
    method: 'POST',
    headers: liveA.auth,
    body: JSON.stringify({
      generation: liveA.generation,
      payload: { kind: 'set', expect: fpA, budget: 99 },
    }),
  });
  assert.equal(tab2Res.status, 409);
  assert.equal(((await tab2Res.json()) as { code: string }).code, 'stale_generation');
  assert.equal(
    JSON.parse(readFileSync(join(projectA.folder, 'temrax.config.json'), 'utf8')).router
      .maxBudgetUsd,
    15,
  );
});

test('live Save matches CLI byte-for-byte, requires confirmation for data release, and handles config_changed', async (t) => {
  const viaClick = makeProject(t, verifyOnly);
  const viaCli = makeProject(t, verifyOnly);
  const live = await openLiveSession(viaClick);
  t.after(() => live.page.stop());

  const fp =
    live.agents.report.workingFolder.state === 'read'
      ? live.agents.report.workingFolder.fingerprint
      : '';

  // 1. Widening provider data release without confirmed:true returns 409 confirmation_required.
  const widenPayload = {
    kind: 'set',
    expect: fp,
    pay: 'api',
    budget: 12,
    atBudget: 'warn',
    timeoutMinutes: 25,
    shares: [
      {
        provider: 'openai',
        operations: ['review'],
        sides: ['base', 'candidate'],
        attachments: false,
      },
    ],
    merge: 'owner',
    collectAfterDelivery: false,
  };
  const unconfirmed = await fetch(live.origin + '/action/agents', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({ generation: live.generation, payload: widenPayload }),
  });
  assert.equal(unconfirmed.status, 409);
  const needConfirm = (await unconfirmed.json()) as { code: string; warnings: string[] };
  assert.equal(needConfirm.code, 'confirmation_required');
  assert.ok(needConfirm.warnings.length > 0);

  // 2. Confirming writes identical bytes to `temrax agents set` and creates zero extra files/commits.
  const confirmed = await fetch(live.origin + '/action/agents', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: live.generation,
      payload: { ...widenPayload, confirmed: true },
    }),
  });
  assert.equal(confirmed.status, 200);
  const saved = (await confirmed.json()) as {
    ok: boolean;
    generation: number;
    inEffect: boolean;
    delivery: string[];
    output: string;
  };
  assert.equal(saved.ok, true);
  assert.equal(saved.inEffect, false);

  const cliRun = await viaCli.run(
    'agents',
    'set',
    '--repository',
    viaCli.folder,
    '--pay',
    'api',
    '--budget',
    '12',
    '--at-budget',
    'warn',
    '--timeout',
    '25',
    '--share',
    'openai:review:base,candidate:no-attachments',
    '--merge',
    'owner',
    '--collect-after-delivery',
    'off',
    '--expect',
    fp,
  );
  assert.equal(cliRun.exit, 0, cliRun.text);
  assert.equal(
    readFileSync(join(viaClick.folder, 'temrax.config.json'), 'utf8'),
    readFileSync(join(viaCli.folder, 'temrax.config.json'), 'utf8'),
  );
  // Every delivery line returned by live Save matches what the CLI printed.
  for (const line of saved.delivery) assert.ok(cliRun.text.includes(line), `missing line: ${line}`);
  // Only temrax.config.json changed in worktree; zero commits created.
  const gitStatus = execFileSync(git, ['-C', viaClick.folder, 'status', '--short'], {
    encoding: 'utf8',
  }).trim();
  assert.equal(gitStatus, 'M temrax.config.json');

  // 3. External edit on disk triggers 409 config_changed with fresh snapshot & zero overwrite.
  const cfgPath = join(viaClick.folder, 'temrax.config.json');
  const modified = readFileSync(cfgPath, 'utf8').replace(
    '"maxBudgetUsd": 12',
    '"maxBudgetUsd": 42',
  );
  writeFileSync(cfgPath, modified, 'utf8');
  const conflict = await fetch(live.origin + '/action/agents', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: saved.generation,
      payload: { kind: 'set', expect: fp, budget: 7 },
    }),
  });
  assert.equal(conflict.status, 409);
  const conflictBody = (await conflict.json()) as {
    code: string;
    message: string;
    generation: number;
    agents: PageData['agents'];
  };
  assert.equal(conflictBody.code, 'config_changed');
  assert.match(conflictBody.message, /opened this page.*click Save again/u);
  assert.doesNotMatch(conflictBody.message, /this command|Run temrax agents/u);
  assert.equal(conflictBody.generation, saved.generation + 1);
  assert.equal(readFileSync(cfgPath, 'utf8'), modified);
  assert.equal(
    conflictBody.agents?.report.workingFolder.state === 'read'
      ? conflictBody.agents.report.workingFolder.matrix.limits.maxBudgetUsd
      : null,
    42,
  );
});

test('static file renders zero Save buttons while live agActionBar wires Save, confirmation, config_changed and disconnect', async (t) => {
  const project = makeProject(t, verifyOnly);
  const agents = await agentsModel({ repository: project.folder, git }, project.host);
  const html = renderPage({
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'invented-static-project', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents,
  });
  assert.match(html, /const LIVE = null;/u);
  assert.doesNotMatch(html, /connectPage\(|connect-src 'self'|\/action\/agents/u);

  // Verify agActionBar behavior in both static mode (LIVE=null) and live mode (LIVE mock) via vm.
  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const source = ['parts.js', 'overview.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');

  function makeNode(tag: string) {
    const node: Record<string, unknown> = {
      tag,
      attrs: {} as Record<string, string>,
      children: [] as unknown[],
      listeners: {} as Record<string, ((ev?: unknown) => void)[]>,
      disabled: false,
      textContent: '',
      setAttribute(k: string, v: string) {
        (this.attrs as Record<string, string>)[k] = v;
        if (k === 'disabled') this.disabled = true;
      },
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        const map = this.listeners as Record<string, ((ev?: unknown) => void)[]>;
        (map[type] ??= []).push(fn);
      },
      append(...items: unknown[]) {
        (this.children as unknown[]).push(...items);
      },
      replaceChildren(...items: unknown[]) {
        this.children = [...items];
      },
    };
    return node;
  }

  function findAll(
    root: unknown,
    pred: (n: Record<string, unknown>) => boolean,
  ): Record<string, unknown>[] {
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

  const staticDoc = {
    getElementById: () => ({
      textContent: JSON.stringify({
        project: { name: 'p' },
        journal: { state: 'collected' },
        cost: null,
        agents: { report: { inEffect: { branch: 'origin/trunk' } } },
      }),
    }),
    createElement: makeNode,
  };
  const staticBar = runInNewContext(
    `const LIVE = null; ${source}; agActionBar({ commandText: 'temrax agents set --budget 10', savePayload: { kind: 'set', expect: '0123456789ab', budget: 10 } })`,
    { document: staticDoc },
  );
  assert.equal(staticBar.attrs['data-action-mode'], 'copy');
  assert.equal(
    findAll(staticBar, (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save')
      .length,
    0,
  );

  // Live mode: clicking Save calls onSaved BEFORE publishAgents and populates agSavedBanner with delivery lines.
  const order: string[] = [];
  let connected = true;
  let nextResp: { status: number; body: Record<string, unknown> } = {
    status: 200,
    body: {
      ok: true,
      generation: 2,
      inEffect: false,
      changes: ['Budget: 10 USD'],
      delivery: [
        'Not in effect yet. To bring the file to origin/trunk, in the top folder of the project:',
        '  git add temrax.config.json',
        '  git commit -m "Update settings" -m "Criterion none: only Temrax settings"',
        'The rules on origin/trunk ask for a review of this change before temrax deliver merges it (assignment_missing).',
      ],
      deliverySteps: [
        {
          kind: 'text',
          text: 'Not in effect yet. To bring the file to origin/trunk, in the top folder of the project:',
        },
        { kind: 'command', text: 'git add temrax.config.json' },
        {
          kind: 'command',
          text: 'git commit -m "Update settings" -m "Criterion none: only Temrax settings"',
        },
        {
          kind: 'text',
          text: 'The rules on origin/trunk ask for a review of this change before temrax deliver merges it (assignment_missing).',
        },
      ],
      agents: { stub: true },
    },
  };
  const ctx = {
    document: staticDoc,
    show: () => order.push('show'),
    LIVE: {
      isConnected: () => connected,
      saveAgents: async () => nextResp,
      publishAgents: () => order.push('publishAgents'),
    },
    onSaved: () => order.push('onSaved'),
  };
  const liveHarness = runInNewContext(
    `${source}; ({
      bar: agActionBar({ commandText: 'temrax agents set --budget 10', savePayload: { kind: 'set', expect: '0123456789ab', budget: 10 }, onSaved }),
      banner: () => agSavedBanner(),
      makeDisconnected: () => agActionBar({ commandText: 'temrax agents set --budget 10', savePayload: { kind: 'set', expect: '0123456789ab', budget: 10 } }),
    })`,
    ctx,
  );
  assert.equal(liveHarness.bar.attrs['data-action-mode'], 'save');
  const saveBtn = findAll(
    liveHarness.bar,
    (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save',
  )[0]!;
  assert.equal(saveBtn.disabled, false);
  for (const fn of (saveBtn.listeners as Record<string, (() => void)[]>).click ?? []) fn();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['show', 'onSaved', 'publishAgents']);
  const bannerJson = JSON.stringify(liveHarness.banner());
  assert.match(bannerJson, /Not in effect yet/u);
  assert.match(bannerJson, /origin\/trunk/u);
  assert.doesNotMatch(bannerJson, /reaches main\./u);
  assert.match(bannerJson, /Criterion none: only Temrax settings/u);
  // Copy command box contains ONLY runnable command lines, never surrounding prose.
  const preNodes = findAll(liveHarness.banner(), (n) => n.tag === 'pre');
  assert.equal(preNodes.length, 1);
  const copiedText = JSON.stringify(preNodes[0]);
  assert.match(copiedText, /git add temrax\.config\.json/u);
  assert.match(copiedText, /Criterion none: only Temrax settings/u);
  assert.doesNotMatch(copiedText, /Not in effect yet|The rules on/u);
  // Prose stays visible on the page outside the copy box.
  assert.match(bannerJson, /The rules on origin\/trunk ask for a review/u);

  // Disconnected state disables Save button.
  connected = false;
  const closedBar = liveHarness.makeDisconnected();
  const closedBtn = findAll(
    closedBar,
    (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save',
  )[0]!;
  assert.equal(closedBtn.disabled, true);
});

test('concurrent snapshot publication during an in-flight action is never rolled back by nextAgents', async (t) => {
  let releaseAction: (() => void) | null = null;
  const started = new Promise<void>((resolve) => {
    releaseAction = resolve;
  });
  let finishAction!: () => void;
  const gate = new Promise<void>((resolve) => {
    finishAction = resolve;
  });
  const baseData: PageData = {
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'old-figures-project', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents: null,
  };
  const page = await startLivePage(liveShell(), undefined, {
    async saveAgents() {
      releaseAction?.();
      await gate;
      return {
        status: 200,
        body: { ok: true },
        nextAgents: { stub: 'fresh-agents' } as unknown as PageData['agents'],
      };
    },
  });
  t.after(() => page.stop());
  page.publish(baseData);

  const url = new URL(page.address);
  const origin = url.origin;
  const code = url.hash.slice('#open='.length);
  const headers = { origin, 'content-type': 'application/json' };
  const { right } = (await (
    await fetch(origin + '/open', { method: 'POST', headers, body: JSON.stringify({ code }) })
  ).json()) as { right: string };
  const auth = { ...headers, authorization: 'Bearer ' + right };
  const { generation } = (await (
    await fetch(origin + '/state', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ since: 0 }),
    })
  ).json()) as { generation: number };

  const inFlight = fetch(origin + '/action/agents', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ generation, payload: { kind: 'set' } }),
  });
  await started;
  // Background collection publishes newer project/cost figures while the action is still awaiting.
  page.publish({ ...baseData, project: { name: 'fresh-figures-project', github: null } });
  finishAction();
  const res = await inFlight;
  assert.equal(res.status, 200);
  const body = (await res.json()) as { generation: number };
  const snap = (await (
    await fetch(origin + '/snapshot', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ generation: body.generation }),
    })
  ).json()) as PageData;
  assert.equal(snap.project.name, 'fresh-figures-project');
  assert.deepEqual(snap.agents, { stub: 'fresh-agents' });
});

test('merging nextAgents after a live action preserves stale, problem, and refreshing status', async (t) => {
  const baseData: PageData = {
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'stale-status-project', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents: null,
  };
  const page = await startLivePage(liveShell(), undefined, {
    async saveAgents() {
      return {
        status: 200,
        body: { ok: true },
        nextAgents: { stub: 'updated-after-stale' } as unknown as PageData['agents'],
      };
    },
  });
  t.after(() => page.stop());
  page.publish(baseData);
  page.stale('Attempted 14:50 UTC. Collection failed.');
  page.refreshing();

  const url = new URL(page.address);
  const origin = url.origin;
  const code = url.hash.slice('#open='.length);
  const headers = { origin, 'content-type': 'application/json' };
  const { right } = (await (
    await fetch(origin + '/open', { method: 'POST', headers, body: JSON.stringify({ code }) })
  ).json()) as { right: string };
  const auth = { ...headers, authorization: 'Bearer ' + right };
  const beforeState = (await (
    await fetch(origin + '/state', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ since: 0 }),
    })
  ).json()) as { generation: number; stale: boolean; problem?: string; refreshing: boolean };
  assert.equal(beforeState.stale, true);
  assert.equal(beforeState.problem, 'Attempted 14:50 UTC. Collection failed.');
  assert.equal(beforeState.refreshing, true);

  const saveRes = await fetch(origin + '/action/agents', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ generation: beforeState.generation, payload: { kind: 'set' } }),
  });
  assert.equal(saveRes.status, 200);
  const saved = (await saveRes.json()) as { generation: number };
  assert.equal(saved.generation, beforeState.generation + 1);

  const afterState = (await (
    await fetch(origin + '/state', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ since: beforeState.generation }),
    })
  ).json()) as { generation: number; stale: boolean; problem?: string; refreshing: boolean };
  assert.equal(afterState.generation, saved.generation);
  assert.equal(afterState.stale, true);
  assert.equal(afterState.problem, 'Attempted 14:50 UTC. Collection failed.');
  assert.equal(afterState.refreshing, true);

  const snap = (await (
    await fetch(origin + '/snapshot', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ generation: saved.generation }),
    })
  ).json()) as PageData;
  assert.deepEqual(snap.agents, { stub: 'updated-after-stale' });
});

test('saving during cached startup (encoded full snapshot) preserves full cost figures', async (t) => {
  const fullCost = { outcomes: [{ delivery: 'PR-42', costUsd: 3.5 }] };
  const overviewOnly: PageData = {
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'cached-startup-project', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents: null,
  };
  const fullEncoded = Buffer.from(JSON.stringify({ ...overviewOnly, cost: fullCost }));
  const page = await startLivePage(liveShell(), undefined, {
    async saveAgents() {
      return {
        status: 200,
        body: { ok: true },
        nextAgents: { stub: 'updated-agents' } as unknown as PageData['agents'],
      };
    },
  });
  t.after(() => page.stop());
  page.publish(overviewOnly, fullEncoded);

  const url = new URL(page.address);
  const origin = url.origin;
  const code = url.hash.slice('#open='.length);
  const headers = { origin, 'content-type': 'application/json' };
  const { right } = (await (
    await fetch(origin + '/open', { method: 'POST', headers, body: JSON.stringify({ code }) })
  ).json()) as { right: string };
  const auth = { ...headers, authorization: 'Bearer ' + right };
  const { generation } = (await (
    await fetch(origin + '/state', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ since: 0 }),
    })
  ).json()) as { generation: number };

  const res1 = await fetch(origin + '/action/agents', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ generation, payload: { kind: 'set' } }),
  });
  assert.equal(res1.status, 200);
  const body1 = (await res1.json()) as { generation: number };
  const snap1 = (await (
    await fetch(origin + '/snapshot', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ generation: body1.generation }),
    })
  ).json()) as PageData;
  assert.deepEqual(snap1.cost, fullCost);
  assert.deepEqual(snap1.agents, { stub: 'updated-agents' });

  // A second save still keeps the full cost figures intact.
  const res2 = await fetch(origin + '/action/agents', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ generation: body1.generation, payload: { kind: 'set' } }),
  });
  assert.equal(res2.status, 200);
  const body2 = (await res2.json()) as { generation: number };
  const snap2 = (await (
    await fetch(origin + '/snapshot', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ generation: body2.generation }),
    })
  ).json()) as PageData;
  assert.deepEqual(snap2.cost, fullCost);
});

test('live.js ignores stale publishAgents responses and older in-flight /snapshot polls', async () => {
  const liveSource = readFileSync(new URL('../src/ui/page/live.js', import.meta.url), 'utf8');
  const holder: {
    api: {
      publishAgents: (agents: unknown, gen: number) => void;
      saveAgents: (payload: unknown) => Promise<unknown>;
    } | null;
  } = { api: null };
  const updates: unknown[] = [];
  const postedGenerations: number[] = [];
  let pollGen = 3;
  let releaseSecondSnapshot: (() => void) | null = null;
  let secondSnapshotStarted!: () => void;
  const secondSnapshotGate = new Promise<void>((resolve) => {
    secondSnapshotStarted = resolve;
  });
  let snapshotCalls = 0;
  let nextPoll: (() => void) | null = null;
  const doc = {
    documentElement: { dataset: {} as Record<string, string> },
    hidden: true,
    getElementById: () => ({ textContent: '' }),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const fetchMock = async (path: string, init?: { body?: string }) => {
    if (path === '/open') return { ok: true, status: 200, json: async () => ({ right: 'r1' }) };
    if (path === '/state')
      return {
        ok: true,
        status: 200,
        json: async () => ({ generation: pollGen, stale: false, refreshing: false }),
      };
    if (path === '/snapshot') {
      snapshotCalls += 1;
      if (snapshotCalls === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            collectedAt: '2030-01-01T00:00:00.000Z',
            agents: { version: 'gen-3' },
          }),
        };
      }
      secondSnapshotStarted();
      await new Promise<void>((resolve) => {
        releaseSecondSnapshot = resolve;
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          collectedAt: '2030-01-01T00:00:00.000Z',
          agents: { version: 'older-gen-4-poll' },
        }),
      };
    }
    if (path === '/action/agents' && init?.body) {
      const parsed = JSON.parse(init.body) as { generation: number };
      postedGenerations.push(parsed.generation);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const ctx = {
    document: doc,
    location: { hash: '#open=' + 'A'.repeat(43), reload: () => {} },
    history: { replaceState: () => {} },
    sessionStorage: { removeItem: () => {}, setItem: () => {}, getItem: () => 'r1' },
    performance: { now: () => 0 },
    addEventListener: () => {},
    fetch: fetchMock,
    AbortSignal: { timeout: () => undefined },
    setTimeout: (fn: () => void) => {
      nextPoll = fn;
      return 1;
    },
    clearTimeout: () => {},
    setInterval: () => 0,
    draw: (
      _data: unknown,
      api: {
        publishAgents: (agents: unknown, gen: number) => void;
        saveAgents: (payload: unknown) => Promise<unknown>;
      },
    ) => {
      holder.api = api;
      return (patch: unknown) => updates.push(patch);
    },
  };
  await runInNewContext(`${liveSource}; connectPage(draw, 'temrax ui')`, ctx);
  assert.ok(holder.api);
  // Older generation (2 < 3) must NOT overwrite displayed agents.
  holder.api.publishAgents({ version: 'stale-gen-2' }, 2);
  assert.equal(updates.length, 0);
  // Start a poll for generation 4 whose /snapshot stays in flight while an action advances to generation 5.
  pollGen = 4;
  (nextPoll as (() => void) | null)?.();
  await secondSnapshotGate;
  holder.api.publishAgents({ version: 'fresh-gen-5' }, 5);
  assert.deepEqual(JSON.parse(JSON.stringify(updates)), [{ agents: { version: 'fresh-gen-5' } }]);
  // Now resolve the older in-flight /snapshot for generation 4: it must NOT overwrite gen 5 or roll generation back!
  (releaseSecondSnapshot as (() => void) | null)?.();
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
  assert.deepEqual(JSON.parse(JSON.stringify(updates)), [{ agents: { version: 'fresh-gen-5' } }]);
  await holder.api.saveAgents({ kind: 'set' });
  assert.deepEqual(postedGenerations, [5]);
});

test('Router 409 config_changed refreshes settings, keeps draft, advances draftFingerprint, and second Save succeeds', async (t) => {
  const project = makeProject(t, verifyOnly);
  const initialAgents = await agentsModel({ repository: project.folder, git }, project.host);
  const oldFp =
    initialAgents.report.workingFolder.state === 'read'
      ? initialAgents.report.workingFolder.fingerprint
      : '';
  // Build refreshed agents where an external edit changed maxBudgetUsd to 42.
  const cfgPath = join(project.folder, 'temrax.config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.router = { ...(cfg.router ?? {}), maxBudgetUsd: 42 };
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  const refreshedAgents = await agentsModel({ repository: project.folder, git }, project.host);
  const newFp =
    refreshedAgents.report.workingFolder.state === 'read'
      ? refreshedAgents.report.workingFolder.fingerprint
      : '';
  assert.notEqual(oldFp, newFp);

  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const source = ['parts.js', 'overview.js', 'agents.js', 'router.js']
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
      if (Array.isArray(n)) {
        for (const c of n) walk(c);
        return;
      }
      const rec = n as Record<string, unknown>;
      if (pred(rec)) out.push(rec);
      if (Array.isArray(rec.children)) for (const c of rec.children) walk(c);
    };
    walk(root);
    return out;
  }

  const doc = {
    getElementById: () => ({
      textContent: JSON.stringify({
        generatedAt: '2030-01-01T00:00:00.000Z',
        project: { name: 'router-retry' },
        journal: { state: 'collected' },
        cost: null,
        agents: initialAgents,
      }),
    }),
    createElement: makeNode,
  };
  const sent: Record<string, unknown>[] = [];
  let calls = 0;
  const ctx2 = {
    document: doc,
    show: () => {},
    standing: () => null,
    addArea: () => {},
  };
  const h2 = runInNewContext(
    `let LIVE = {
      isConnected: () => true,
      saveAgents: async (payload) => {
        sent.push(payload);
        calls += 1;
        if (calls === 1) {
          return {
            status: 409,
            body: { ok: false, code: 'config_changed', generation: 2, message: 'changed', agents: refreshedAgents },
          };
        }
        return {
          status: 200,
          body: { ok: true, generation: 3, inEffect: false, changes: [], delivery: [], agents: refreshedAgents },
        };
      },
      publishAgents: (nextAgents) => { DATA.agents = nextAgents; },
    };
    ${source};
    ({
      stageTimeout: (mins) => rtSetField(DATA.agents, 'timeoutMinutes', mins),
      draw: () => drawRouter(),
      state: () => ({ draft: RT_STATE.draft, fp: RT_STATE.draftFingerprint, notice: AG_LIVE_NOTICE }),
    })`,
    { ...ctx2, sent, calls, refreshedAgents },
  );
  h2.stageTimeout(25);
  assert.equal(h2.state().fp, oldFp);
  const tree1 = h2.draw();
  const save1 = findAll(
    tree1,
    (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save',
  )[0] as { listeners: Record<string, (() => void)[]> };
  for (const fn of save1.listeners.click ?? []) fn();
  await new Promise((r) => setImmediate(r));
  // After 409 config_changed: notice shown, draft preserved, draftFingerprint updated to newFp!
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.expect, oldFp);
  assert.deepEqual(JSON.parse(JSON.stringify(h2.state().draft)), { timeoutMinutes: 25 });
  assert.equal(h2.state().fp, newFp);
  assert.ok(h2.state().notice);

  // Second Save click succeeds with the refreshed fingerprint!
  const tree2 = h2.draw();
  const save2 = findAll(
    tree2,
    (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save',
  )[0] as { listeners: Record<string, (() => void)[]> };
  for (const fn of save2.listeners.click ?? []) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.expect, newFp);
  assert.equal(sent[1]!.timeoutMinutes, 25);
  assert.equal(sent[1]!.budget, undefined);
  assert.equal(h2.state().draft, null);
});

test('Agents 409 config_changed keeps staged choices and one conflict notice so second Save succeeds', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const initialCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  initialCfg.schemaVersion = 10;
  initialCfg.models = [
    {
      id: 'team-model-high',
      provider: 'openai',
      family: 'gpt',
      model: 'team/model',
      effort: 'high',
    },
  ];
  initialCfg.agents = [{ agent: 'helper', client: 'codex', profiles: ['team-model-high'] }];
  writeFileSync(cfgPath, `${JSON.stringify(initialCfg, null, 2)}\n`, 'utf8');
  const initialAgents = await agentsModel({ repository: project.folder, git }, project.host);
  const oldFp =
    initialAgents.report.workingFolder.state === 'read'
      ? initialAgents.report.workingFolder.fingerprint
      : '';

  const externalCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  externalCfg.router = { ...(externalCfg.router ?? {}), maxBudgetUsd: 55 };
  writeFileSync(cfgPath, `${JSON.stringify(externalCfg, null, 2)}\n`, 'utf8');
  const refreshedAgents = await agentsModel({ repository: project.folder, git }, project.host);
  const newFp =
    refreshedAgents.report.workingFolder.state === 'read'
      ? refreshedAgents.report.workingFolder.fingerprint
      : '';
  assert.notEqual(oldFp, newFp);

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
      if (Array.isArray(n)) {
        for (const c of n) walk(c);
        return;
      }
      const rec = n as Record<string, unknown>;
      if (pred(rec)) out.push(rec);
      if (Array.isArray(rec.children)) for (const c of rec.children) walk(c);
    };
    walk(root);
    return out;
  }
  const doc = {
    getElementById: () => ({
      textContent: JSON.stringify({
        generatedAt: '2030-01-01T00:00:00.000Z',
        project: { name: 'agents-retry' },
        journal: { state: 'collected' },
        cost: null,
        agents: initialAgents,
      }),
    }),
    createElement: makeNode,
  };
  const sent: Record<string, unknown>[] = [];
  let calls = 0;
  const harness = runInNewContext(
    `let LIVE = {
      isConnected: () => true,
      saveAgents: async (payload) => {
        sent.push(payload);
        calls += 1;
        if (calls === 1) {
          return {
            status: 409,
            body: { ok: false, code: 'config_changed', generation: 2, message: 'changed', agents: refreshedAgents },
          };
        }
        return {
          status: 200,
          body: { ok: true, generation: 3, inEffect: false, changes: [], delivery: [], agents: refreshedAgents },
        };
      },
      publishAgents: (nextAgents) => { DATA.agents = nextAgents; },
    };
    ${source};
    ({
      draw: () => drawAgents(),
      stageEdit: () => {
        drawAgents();
        agStageEdit(DATA.agents.report.workingFolder.matrix, {
          agent: 'helper',
          starter: 'codex',
          remove: false,
          callerModel: false,
          models: [{ provider: 'openai', model: 'team/model', effort: 'xhigh' }],
        });
      },
      state: () => ({
        fp: AG_STATE.fingerprint,
        stale: AG_STATE.stale,
        stagedSize: AG_STATE.staged.size,
        notice: AG_LIVE_NOTICE,
      }),
    })`,
    {
      document: doc,
      show: () => {},
      addArea: () => {},
      arrow: () => null,
      sent,
      calls,
      refreshedAgents,
    },
  );
  harness.stageEdit();
  assert.equal(harness.state().fp, oldFp);
  const tree1 = harness.draw();
  const save1 = findAll(
    tree1,
    (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save',
  )[0] as { listeners: Record<string, (() => void)[]> };
  assert.ok(save1);
  for (const fn of save1.listeners.click ?? []) fn();
  await new Promise((r) => setImmediate(r));

  // After 409 config_changed: staged choices stay visible, AG_STATE.stale stays null (no duplicate banner),
  // AG_STATE.fingerprint advances to newFp, and Save stays enabled for Save #2!
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.expect, oldFp);
  assert.equal(harness.state().fp, newFp);
  assert.equal(harness.state().stale, null);
  assert.equal(harness.state().stagedSize, 1);
  assert.ok(harness.state().notice);

  const tree2 = harness.draw();
  assert.doesNotMatch(JSON.stringify(tree2), /Review my choices/u);
  const save2 = findAll(
    tree2,
    (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save',
  )[0] as { listeners: Record<string, (() => void)[]> };
  assert.ok(save2, 'Save button must remain visible on #/agents after 409 config_changed');
  for (const fn of save2.listeners.click ?? []) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.expect, newFp);
  assert.equal(harness.state().stagedSize, 0);
});

test('model names containing a slash (team/model and openai/custom) are accepted by agents.js and saved cleanly by set.ts', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.schemaVersion = 10;
  cfg.models = [
    {
      id: 'team-model-high',
      provider: 'openai',
      family: 'gpt',
      model: 'team/model',
      effort: 'high',
    },
  ];
  cfg.agents = [{ agent: 'helper', client: 'codex', profiles: ['team-model-high'] }];
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

  const agents = await agentsModel({ repository: project.folder, git }, project.host);
  const fp =
    agents.report.workingFolder.state === 'read' ? agents.report.workingFolder.fingerprint : '';
  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const source = ['parts.js', 'overview.js', 'agents.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');
  const doc = {
    getElementById: () => ({
      textContent: JSON.stringify({
        project: { name: 'slash-model' },
        journal: { state: 'collected' },
        cost: null,
        agents,
      }),
    }),
    createElement: (tag: string) => ({
      tag,
      attrs: {} as Record<string, string>,
      children: [] as unknown[],
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      },
      addEventListener() {},
      append(...items: unknown[]) {
        this.children.push(...items);
      },
      replaceChildren(...items: unknown[]) {
        this.children = [...items];
      },
    }),
  };

  const result = runInNewContext(
    `const LIVE = null; ${source};
    const providersByModel = agProvidersByModel([], [
      { provider: 'openai', model: 'team/model' },
      { provider: 'openai', model: 'openai/custom' },
    ]);
    const tokenTeam = agModelToken({ provider: 'openai', model: 'team/model', effort: 'xhigh' }, providersByModel);
    const tokenPrefixed = agModelToken({ provider: 'openai', model: 'openai/custom', effort: 'high' }, providersByModel);
    const reviewPrefixed = agReviewName({ catalog: { models: [] } }, 'openai', 'openai/custom');
    const action = agSetAction(
      [{ agent: 'helper', starter: 'codex', remove: false, callerModel: false, models: [{ provider: 'openai', model: 'team/model', effort: 'xhigh' }] }],
      ${JSON.stringify(fp)},
      [],
      [{ provider: 'openai', model: 'team/model' }],
    );
    const validTeam = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/u.test('team/model');
    ({ tokenTeam, tokenPrefixed, reviewPrefixed, action, validTeam });`,
    { document: doc, show: () => {}, standing: () => null, addArea: () => {} },
  );
  assert.equal(result.validTeam, true);
  assert.equal(result.tokenTeam, 'team/model:xhigh');
  assert.equal(result.tokenPrefixed, 'openai/openai/custom:high');
  assert.equal(result.reviewPrefixed, 'openai/openai/custom');

  const live = await openLiveSession(project);
  t.after(() => live.page.stop());
  const saveRes = await fetch(live.origin + '/action/agents', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({ generation: live.generation, payload: result.action.savePayload }),
  });
  assert.equal(saveRes.status, 200);
  const updated = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.ok(
    updated.models.some(
      (m: { model: string; effort: string }) => m.model === 'team/model' && m.effort === 'xhigh',
    ),
  );
});

test('config_changed keeps staged choices in both arrival orders on Agents and Router', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const initialCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  initialCfg.schemaVersion = 10;
  initialCfg.models = [
    {
      id: 'team-model-high',
      provider: 'openai',
      family: 'gpt',
      model: 'team/model',
      effort: 'high',
    },
  ];
  initialCfg.agents = [{ agent: 'helper', client: 'codex', profiles: ['team-model-high'] }];
  writeFileSync(cfgPath, `${JSON.stringify(initialCfg, null, 2)}\n`, 'utf8');
  const initialAgents = await agentsModel({ repository: project.folder, git }, project.host);
  const oldFp =
    initialAgents.report.workingFolder.state === 'read'
      ? initialAgents.report.workingFolder.fingerprint
      : '';

  const externalCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  externalCfg.router = { ...(externalCfg.router ?? {}), maxBudgetUsd: 55 };
  writeFileSync(cfgPath, `${JSON.stringify(externalCfg, null, 2)}\n`, 'utf8');
  const refreshedAgents = await agentsModel({ repository: project.folder, git }, project.host);
  const newFp =
    refreshedAgents.report.workingFolder.state === 'read'
      ? refreshedAgents.report.workingFolder.fingerprint
      : '';
  assert.notEqual(oldFp, newFp);

  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const source = ['parts.js', 'overview.js', 'router.js', 'agents.js']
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
      if (Array.isArray(n)) {
        for (const c of n) walk(c);
        return;
      }
      const rec = n as Record<string, unknown>;
      if (pred(rec)) out.push(rec);
      if (Array.isArray(rec.children)) for (const c of rec.children) walk(c);
    };
    walk(root);
    return out;
  }

  // Test BOTH arrival orders on Agents and Router:
  // 'poll-first': background poll updates DATA.agents & redraws while 409 config_changed is in flight
  // 'conflict-first': 409 config_changed returns before background poll arrives
  for (const order of ['poll-first', 'conflict-first'] as const) {
    // 1. Agents area
    let resolveFirstAgents!: (value: unknown) => void;
    const sentAgents: Record<string, unknown>[] = [];
    let agentsCalls = 0;
    const docA = {
      getElementById: () => ({
        textContent: JSON.stringify({
          generatedAt: '2030-01-01T00:00:00.000Z',
          project: { name: `agents-${order}` },
          journal: { state: 'collected' },
          cost: null,
          agents: initialAgents,
        }),
      }),
      createElement: makeNode,
    };
    const agHarness = runInNewContext(
      `let LIVE = {
        isConnected: () => true,
        saveAgents: (payload) => {
          sentAgents.push(payload);
          agentsCalls += 1;
          if (agentsCalls === 1) return new Promise((resolve) => { setResolveFirst(resolve); });
          return Promise.resolve({
            status: 200,
            body: { ok: true, generation: 3, inEffect: false, changes: [], delivery: [], deliverySteps: [], agents: refreshedAgents },
          });
        },
        publishAgents: (nextAgents) => { DATA.agents = nextAgents; drawAgents(); },
      };
      ${source};
      ({
        draw: () => drawAgents(),
        pollRefresh: () => { DATA.agents = refreshedAgents; drawAgents(); },
        stageEdit: () => {
          drawAgents();
          agStageEdit(DATA.agents.report.workingFolder.matrix, {
            agent: 'helper',
            starter: 'codex',
            remove: false,
            callerModel: false,
            models: [{ provider: 'openai', model: 'team/model', effort: 'xhigh' }],
          });
        },
        state: () => ({
          fp: AG_STATE.fingerprint,
          stale: AG_STATE.stale,
          stagedSize: AG_STATE.staged.size,
        }),
      })`,
      {
        document: docA,
        show: () => {},
        addArea: () => {},
        arrow: () => null,
        sentAgents,
        agentsCalls,
        refreshedAgents,
        setResolveFirst: (fn: (v: unknown) => void) => {
          resolveFirstAgents = fn;
        },
      },
    );
    agHarness.stageEdit();
    const treeA1 = agHarness.draw();
    const saveA1 = findAll(
      treeA1,
      (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save',
    )[0] as { listeners: Record<string, (() => void)[]> };
    for (const fn of saveA1.listeners.click ?? []) fn();

    if (order === 'poll-first') {
      // Background poll arrives while 409 is still in flight -> agBindDraft parks choices in stale.
      agHarness.pollRefresh();
      assert.ok(agHarness.state().stale !== null);
    }
    resolveFirstAgents({
      status: 409,
      body: {
        ok: false,
        code: 'config_changed',
        generation: 2,
        message: 'changed',
        agents: refreshedAgents,
      },
    });
    await new Promise((r) => setImmediate(r));
    if (order === 'conflict-first') agHarness.pollRefresh();

    assert.equal(agHarness.state().fp, newFp, `Agents ${order}: fingerprint`);
    assert.equal(agHarness.state().stagedSize, 1, `Agents ${order}: staged choices preserved`);
    assert.equal(agHarness.state().stale, null, `Agents ${order}: stale restored`);
    const treeA2 = agHarness.draw();
    const saveA2 = findAll(
      treeA2,
      (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save',
    )[0] as { listeners: Record<string, (() => void)[]> };
    assert.ok(saveA2, `Agents ${order}: Save button available for retry`);
    for (const fn of saveA2.listeners.click ?? []) fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(sentAgents.length, 2, `Agents ${order}: second Save sent`);
    assert.equal(sentAgents[1]!.expect, newFp, `Agents ${order}: second Save uses fresh expect`);

    // 2. Router area
    let resolveFirstRouter!: (value: unknown) => void;
    const sentRouter: Record<string, unknown>[] = [];
    let routerCalls = 0;
    const docR = {
      getElementById: () => ({
        textContent: JSON.stringify({
          generatedAt: '2030-01-01T00:00:00.000Z',
          project: { name: `router-${order}` },
          journal: { state: 'collected' },
          cost: null,
          agents: initialAgents,
        }),
      }),
      createElement: makeNode,
    };
    const rtHarness = runInNewContext(
      `let LIVE = {
        isConnected: () => true,
        saveAgents: (payload) => {
          sentRouter.push(payload);
          routerCalls += 1;
          if (routerCalls === 1) return new Promise((resolve) => { setResolveFirst(resolve); });
          return Promise.resolve({
            status: 200,
            body: { ok: true, generation: 3, inEffect: false, changes: [], delivery: [], deliverySteps: [], agents: refreshedAgents },
          });
        },
        publishAgents: (nextAgents) => { DATA.agents = nextAgents; drawRouter(); },
      };
      ${source};
      ({
        draw: () => drawRouter(),
        pollRefresh: () => { DATA.agents = refreshedAgents; drawRouter(); },
        editTimeout: (minutes) => rtSetField(DATA.agents, 'timeoutMinutes', minutes),
        state: () => ({
          draft: RT_STATE.draft,
          draftFp: RT_STATE.draftFingerprint,
        }),
      })`,
      {
        document: docR,
        show: () => {},
        addArea: () => {},
        arrow: () => null,
        sentRouter,
        routerCalls,
        refreshedAgents,
        setResolveFirst: (fn: (v: unknown) => void) => {
          resolveFirstRouter = fn;
        },
      },
    );
    rtHarness.editTimeout(25);
    const treeR1 = rtHarness.draw();
    const saveR1 = findAll(
      treeR1,
      (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save',
    )[0] as { listeners: Record<string, (() => void)[]> };
    for (const fn of saveR1.listeners.click ?? []) fn();

    if (order === 'poll-first') rtHarness.pollRefresh();
    resolveFirstRouter({
      status: 409,
      body: {
        ok: false,
        code: 'config_changed',
        generation: 2,
        message: 'changed',
        agents: refreshedAgents,
      },
    });
    await new Promise((r) => setImmediate(r));
    if (order === 'conflict-first') rtHarness.pollRefresh();

    assert.equal(rtHarness.state().draftFp, newFp, `Router ${order}: draftFingerprint`);
    assert.equal(rtHarness.state().draft?.timeoutMinutes, 25, `Router ${order}: draft preserved`);
    const treeR2 = rtHarness.draw();
    const saveR2 = findAll(
      treeR2,
      (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save',
    )[0] as { listeners: Record<string, (() => void)[]> };
    assert.ok(saveR2, `Router ${order}: Save button available for retry`);
    for (const fn of saveR2.listeners.click ?? []) fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(sentRouter.length, 2, `Router ${order}: second Save sent`);
    assert.equal(sentRouter[1]!.expect, newFp, `Router ${order}: second Save uses fresh expect`);
    assert.equal(sentRouter[1]!.timeoutMinutes, 25, `Router ${order}: timeout preserved`);
  }
});

test('non-GitHub pull-request delivery prose never enters the copied shell command block', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  // Point origin at a non-GitHub host and switch on review on a committed main so saving
  // requires a pull request at the Git host (`github: false`).
  execFileSync(git, [
    '-C',
    project.folder,
    'remote',
    'set-url',
    'origin',
    'https://gitlab.example.com/acme/demo.git',
  ]);
  const applyRes = await project.run(
    'agents',
    'apply',
    '--setup',
    'review',
    '--writers',
    'claude',
    '--repository',
    project.folder,
  );
  assert.equal(applyRes.exit, 0, applyRes.text);
  execFileSync(git, ['-C', project.folder, 'add', 'temrax.config.json']);
  execFileSync(git, [
    '-c',
    'user.name=Example',
    '-c',
    'user.email=e@example.invalid',
    '-C',
    project.folder,
    'commit',
    '-m',
    'Enable review',
  ]);
  execFileSync(git, ['-C', project.folder, 'update-ref', 'refs/remotes/origin/main', 'HEAD']);

  const fp = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  const res = await handleAgentSaveAction(
    { kind: 'set', expect: fp, timeoutMinutes: 25, confirmed: true },
    { repository: project.folder, git, host: project.host },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  if (!res.body.ok) return;
  assert.ok(
    res.body.delivery.some((line) =>
      line.includes('Open a pull request for this branch at your Git host.'),
    ),
  );

  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const source = ['parts.js', 'overview.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');
  const copiedCommands: string[] = [];
  const doc = {
    getElementById: () => ({
      textContent: JSON.stringify({
        project: { name: 'gitlab-pr' },
        journal: { state: 'collected' },
        cost: null,
        agents: { report: { inEffect: { branch: 'origin/main' } } },
      }),
    }),
    createElement: (tag: string) => ({
      tag,
      attrs: {} as Record<string, string>,
      children: [] as unknown[],
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      },
      addEventListener() {},
      append(...items: unknown[]) {
        this.children.push(...items);
      },
      replaceChildren(...items: unknown[]) {
        this.children = [...items];
      },
    }),
  };
  const banner = runInNewContext(
    `const LIVE = null;
    ${source};
    const origCommand = command;
    command = (text) => { copiedCommands.push(String(text)); return origCommand(text); };
    AG_LIVE_SAVED = {
      delivery: saveBody.delivery,
      deliverySteps: saveBody.deliverySteps,
      changes: saveBody.changes,
      inEffect: saveBody.inEffect,
    };
    agSavedBanner();`,
    {
      document: doc,
      show: () => {},
      standing: () => null,
      addArea: () => {},
      saveBody: res.body,
      copiedCommands,
    },
  );
  assert.ok(
    copiedCommands.length >= 2,
    `expected separate command blocks, got ${copiedCommands.length}`,
  );
  for (const cmd of copiedCommands) {
    assert.doesNotMatch(
      cmd,
      /Open a pull request for this branch at your Git host\./u,
      `prose leaked into copied command block: ${cmd}`,
    );
  }
  assert.ok(copiedCommands.some((cmd) => cmd.includes('git push -u origin')));
  assert.ok(copiedCommands.some((cmd) => cmd.includes('temrax deliver')));
  assert.match(JSON.stringify(banner), /Open a pull request for this branch at your Git host\./u);
});

test('reloading live page directly at #/agents sets generation before first draw so Look up again starts enabled', async () => {
  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const liveJs = readFileSync(new URL('live.js', pageDir), 'utf8');
  const statusEl = { textContent: '' };
  let connectedAtFirstDraw: boolean | null = null;
  let timerCount = 0;
  const ctx = {
    document: {
      documentElement: { dataset: {} as Record<string, string> },
      hidden: false,
      activeElement: null,
      getElementById: (id: string) => (id === 'live-status' ? statusEl : null),
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    location: { hash: '#/agents', reload: () => {} },
    history: { replaceState: () => {} },
    sessionStorage: {
      getItem: (key: string) => (key === 'temrax-ui' ? 'r'.repeat(43) : null),
      setItem: () => {},
      removeItem: () => {},
    },
    performance: { now: () => 1000 },
    AbortSignal: { timeout: () => undefined },
    addEventListener: () => {},
    setTimeout: () => ++timerCount,
    clearTimeout: () => {},
    setInterval: () => 0,
    requestAnimationFrame: (cb: () => void) => cb(),
    fetch: async (path: string) => {
      if (path === '/state') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ generation: 1, stale: false, refreshing: false }),
        };
      }
      if (path === '/snapshot') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            format: 'temrax-ui/1',
            collectedAt: '2030-01-01T00:00:00.000Z',
            project: { name: 'reload-agents' },
            journal: { state: 'collected' },
            cost: null,
            agents: null,
          }),
        };
      }
      return { ok: false, status: 404, json: async () => null };
    },
  };
  await runInNewContext(
    `${liveJs};
    connectPage((data, liveApi) => {
      recordDraw(liveApi.isConnected());
      return () => {};
    }, 'temrax ui');`,
    {
      ...ctx,
      recordDraw: (connected: boolean) => {
        if (connectedAtFirstDraw === null) connectedAtFirstDraw = connected;
      },
    },
  );
  assert.equal(
    connectedAtFirstDraw,
    true,
    'liveApi.isConnected() must be true during the initial draw after reload at #/agents',
  );
});

test('saved banner follows live Git state across save -> commit -> push -> landed and clears on foreign change', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const bare = join(project.folder, '..', 'origin-p6.git');
  execFileSync(git, ['init', '--bare', bare]);
  execFileSync(git, ['-C', project.folder, 'branch', '-M', 'main']);
  execFileSync(git, ['-C', project.folder, 'remote', 'set-url', 'origin', bare]);
  execFileSync(git, ['-C', project.folder, 'push', '-u', 'origin', 'main']);
  execFileSync(git, ['-C', project.folder, 'remote', 'set-head', 'origin', 'main']);

  // Enable review on main so a subsequent edit goes through a feature branch PR workflow.
  const applyRes = await project.run(
    'agents',
    'apply',
    '--setup',
    'review',
    '--writers',
    'claude',
    '--repository',
    project.folder,
  );
  assert.equal(applyRes.exit, 0, applyRes.text);
  execFileSync(git, ['-C', project.folder, 'add', 'temrax.config.json']);
  execFileSync(git, [
    '-c',
    'user.name=Example',
    '-c',
    'user.email=e@example.invalid',
    '-C',
    project.folder,
    'commit',
    '-m',
    'Enable review',
  ]);
  execFileSync(git, ['-C', project.folder, 'push', 'origin', 'main']);

  // Step 1: Save on the live page -> Not in effect yet, includes git add & git commit & git push.
  const fp0 = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  const saveRes = await handleAgentSaveAction(
    { kind: 'set', expect: fp0, timeoutMinutes: 25, confirmed: true },
    { repository: project.folder, git, host: project.host },
  );
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.body.ok, true);
  if (!saveRes.body.ok) return;
  const afterSave = await agentsModel({ repository: project.folder, git }, project.host);

  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const source = ['parts.js', 'overview.js', 'router.js', 'agents.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');
  const makeNode = (tag: string) => ({
    tag,
    attrs: {} as Record<string, string>,
    children: [] as unknown[],
    setAttribute(k: string, v: string) {
      this.attrs[k] = v;
    },
    addEventListener() {},
    append(...items: unknown[]) {
      this.children.push(...items);
    },
    replaceChildren(...items: unknown[]) {
      this.children = [...items];
    },
  });
  const doc = {
    getElementById: () => ({
      textContent: JSON.stringify({
        generatedAt: '2030-01-01T00:00:00.000Z',
        project: { name: 'p6-lifecycle' },
        journal: { state: 'collected' },
        cost: null,
        agents: afterSave,
      }),
    }),
    createElement: makeNode,
  };
  const harness = runInNewContext(
    `const LIVE = null;
    ${source};
    AG_LIVE_SAVED = {
      fingerprint: saveBody.fingerprint,
      delivery: saveBody.delivery,
      deliverySteps: saveBody.deliverySteps,
      changes: saveBody.changes,
      inEffect: saveBody.inEffect,
    };
    ({
      updateAgents: (next) => { DATA.agents = next; },
      drawAgentsBanner: () => { drawAgents(); return agSavedBanner(); },
      drawOverview: () => drawOverview(),
      drawRouterBanner: () => { drawRouter(); return agSavedBanner(); },
      banner: () => agSavedBanner(),
      editTimeout: (m) => rtSetField(DATA.agents, 'timeoutMinutes', m),
    })`,
    {
      document: doc,
      show: () => {},
      standing: () => null,
      addArea: () => {},
      arrow: () => null,
      saveBody: saveRes.body,
    },
  );

  const bSave = JSON.stringify(harness.drawAgentsBanner());
  assert.match(bSave, /Saved\. Not in effect yet\./u);
  assert.match(bSave, /git add temrax\.config\.json/u);
  assert.match(bSave, /git commit/u);
  assert.match(bSave, /git push -u origin/u);

  // Step 2: Commit on feature branch -> redraw + switch Overview -> Agents: NO git add / git commit!
  execFileSync(git, ['-C', project.folder, 'switch', '-c', 'temrax/agents-p6']);
  execFileSync(git, ['-C', project.folder, 'add', 'temrax.config.json']);
  execFileSync(git, [
    '-c',
    'user.name=Example',
    '-c',
    'user.email=e@example.invalid',
    '-C',
    project.folder,
    'commit',
    '-m',
    'Update timeout',
  ]);
  const afterCommit = await agentsModel({ repository: project.folder, git }, project.host);
  harness.updateAgents(afterCommit);
  harness.drawOverview();
  const bCommit = JSON.stringify(harness.drawAgentsBanner());
  assert.match(bCommit, /Saved\. Not in effect yet\./u);
  assert.doesNotMatch(bCommit, /git add temrax\.config\.json/u);
  assert.doesNotMatch(bCommit, /git commit/u);
  assert.match(bCommit, /git push -u origin temrax\/agents-p6/u);
  assert.match(bCommit, /temrax deliver/u);

  // Step 3: Push feature branch -> redraw + switch Router -> Agents: NO git push either!
  execFileSync(git, ['-C', project.folder, 'push', '-u', 'origin', 'temrax/agents-p6']);
  const afterPush = await agentsModel({ repository: project.folder, git }, project.host);
  harness.updateAgents(afterPush);
  harness.drawRouterBanner();
  const bPush = JSON.stringify(harness.drawAgentsBanner());
  assert.match(bPush, /Saved\. Not in effect yet\./u);
  assert.doesNotMatch(bPush, /git add|git commit|git push/u);
  assert.match(bPush, /temrax deliver/u);

  // Step 4: Land on origin/main -> redraw + switch Overview -> Agents: short "In effect on origin/main now." line only!
  execFileSync(git, ['-C', project.folder, 'switch', 'main']);
  execFileSync(git, ['-C', project.folder, 'merge', '--ff-only', 'temrax/agents-p6']);
  execFileSync(git, ['-C', project.folder, 'push', 'origin', 'main']);
  const afterLand = await agentsModel({ repository: project.folder, git }, project.host);
  harness.updateAgents(afterLand);
  harness.drawOverview();
  const bLand = JSON.stringify(harness.drawAgentsBanner());
  assert.match(bLand, /In effect on origin\/main now\./u);
  assert.doesNotMatch(bLand, /Not in effect yet|git add|git commit|git push|temrax deliver/u);

  // Step 5: Next change makes "In effect on origin/main now." disappear.
  harness.editTimeout(40);
  assert.equal(harness.banner(), null);

  // Step 6: Foreign change to working temrax.config.json clears our "Saved" banner completely.
  const fpLand = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  const save2 = await handleAgentSaveAction(
    { kind: 'set', expect: fpLand, timeoutMinutes: 35, confirmed: true },
    { repository: project.folder, git, host: project.host },
  );
  assert.equal(save2.status, 200);
  assert.equal(save2.body.ok, true);
  if (!save2.body.ok) return;
  const afterSave2 = await agentsModel({ repository: project.folder, git }, project.host);
  // Simulate somebody else changing temrax.config.json on disk.
  const otherCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  otherCfg.router.timeoutMs = 45 * 60_000;
  writeFileSync(cfgPath, `${JSON.stringify(otherCfg, null, 2)}\n`, 'utf8');
  const afterForeign = await agentsModel({ repository: project.folder, git }, project.host);
  const foreignHarness = runInNewContext(
    `const LIVE = null;
    ${source};
    AG_LIVE_SAVED = {
      fingerprint: saveBody.fingerprint,
      delivery: saveBody.delivery,
      deliverySteps: saveBody.deliverySteps,
      changes: saveBody.changes,
      inEffect: saveBody.inEffect,
    };
    ({
      before: () => agSavedBanner(),
      afterForeign: (next) => { DATA.agents = next; drawAgents(); return agSavedBanner(); },
    })`,
    {
      document: {
        getElementById: () => ({
          textContent: JSON.stringify({
            generatedAt: '2030-01-01T00:00:00.000Z',
            project: { name: 'p6-foreign' },
            journal: { state: 'collected' },
            cost: null,
            agents: afterSave2,
          }),
        }),
        createElement: makeNode,
      },
      show: () => {},
      standing: () => null,
      addArea: () => {},
      arrow: () => null,
      saveBody: save2.body,
    },
  );
  assert.ok(foreignHarness.before() !== null);
  assert.equal(foreignHarness.afterForeign(afterForeign), null);
});

test('P90: Router held-draft stale notice matches live Save availability vs unavailable Save', async (t) => {
  const project = makeProject(t, verifyOnly);
  const agents = await agentsModel({ repository: project.folder, git }, project.host);
  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const source = ['parts.js', 'overview.js', 'router.js', 'agents.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');
  const makeNode = (tag: string) => ({
    tag,
    attrs: {} as Record<string, string>,
    children: [] as unknown[],
    setAttribute(k: string, v: string) {
      this.attrs[k] = v;
    },
    addEventListener() {},
    append(...items: unknown[]) {
      this.children.push(...items);
    },
    replaceChildren(...items: unknown[]) {
      this.children = [...items];
    },
  });
  const textOf = (node: unknown): string => {
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(textOf).join(' ');
    if (!node || typeof node !== 'object') return '';
    const children = (node as { children?: unknown[] }).children;
    return Array.isArray(children) ? children.map(textOf).join(' ') : '';
  };
  const renderStale = (liveApi: unknown) => {
    const doc = {
      getElementById: () => ({
        textContent: JSON.stringify({
          generatedAt: '2030-01-01T00:00:00.000Z',
          project: { name: 'p90-router' },
          journal: { state: 'collected' },
          cost: null,
          agents,
        }),
      }),
      createElement: makeNode,
    };
    const panel = runInNewContext(
      `${source};
      rtSetField(DATA.agents, 'timeoutMinutes', 25);
      RT_STATE.draftFingerprint = 'stale-fp-before-edit';
      drawRouter();`,
      {
        document: doc,
        show: () => {},
        standing: () => null,
        addArea: () => {},
        arrow: () => null,
        LIVE: liveApi,
      },
    );
    return textOf(panel);
  };

  const withSave = renderStale({
    isConnected: () => true,
    saveAgents: async () => ({ status: 200, body: { ok: true } }),
    publishAgents: () => {},
  });
  assert.ok(
    withSave.includes(
      'temrax.config.json changed while you were editing. Your changes are still here. Click Save to review the latest settings before saving again.',
    ),
    withSave,
  );
  assert.ok(withSave.includes('Discard all'));

  const disconnected = renderStale({
    isConnected: () => false,
    saveAgents: async () => ({ status: 200, body: { ok: true } }),
    publishAgents: () => {},
  });
  assert.ok(
    disconnected.includes(
      'temrax.config.json changed while you were editing. Your changes are still here. Check the latest settings before applying them.',
    ),
    disconnected,
  );

  const staticPage = renderStale(null);
  assert.ok(
    staticPage.includes(
      'temrax.config.json changed while you were editing. Your changes are still here. Check the latest settings before applying them.',
    ),
    staticPage,
  );
});

test('c point 7: sendAction retries once on stale_generation when basis is unchanged and refuses with updated page and kept draft when editor changed file', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const initialAgents = await agentsModel({ repository: project.folder, git }, project.host);
  const makeSnapshot = (agents: PageData['agents']): PageData => ({
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'c-point-7', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents,
  });

  const page = await startLivePage(
    liveShell(),
    undefined,
    liveActionsFor(project.host, project.folder, git),
  );
  t.after(() => page.stop());
  page.publish(makeSnapshot(initialAgents));

  // Real watcher on temrax.config.json republishing fresh snapshots (mimicking live-session watchProject).
  let watcherClosed = false;
  let watcherDone = Promise.resolve();
  const fsWatcher = watch(project.folder, (_event, filename) => {
    if (watcherClosed || (filename && filename !== 'temrax.config.json')) return;
    watcherDone = watcherDone.then(async () => {
      if (watcherClosed) return;
      try {
        const fresh = await agentsModel({ repository: project.folder, git }, project.host);
        if (!watcherClosed) page.publish(makeSnapshot(fresh));
      } catch {
        // Ignore teardown races once the watcher is closing.
      }
    });
  });
  const stopWatcher = async () => {
    watcherClosed = true;
    fsWatcher.close();
    await watcherDone;
  };
  t.after(stopWatcher);

  const url = new URL(page.address);
  const origin = url.origin;
  const openCode = url.hash.slice('#open='.length);
  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const liveJs = readFileSync(new URL('live.js', pageDir), 'utf8');
  const uiJs = ['parts.js', 'overview.js', 'router.js', 'agents.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');

  const scheduledDelays: number[] = [];
  const clearedTimers: number[] = [];
  let nextTimerId = 1;
  type TestLiveApi = {
    saveAgents: (p: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
    refreshModels: (p?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
    publishAgents: (a: unknown, g: number) => void;
  };
  const liveState: { api: TestLiveApi | null; data: PageData | null } = { api: null, data: null };
  const postedActions: { path: string; generation: number }[] = [];

  const realFetch = globalThis.fetch;
  const statusEl = { textContent: '' };
  const makeNode = (tag: string) => ({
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
  });

  const vmResult = await runInNewContext(
    `(async () => {
      let LIVE = null;
      ${uiJs};
      ${liveJs};
      await connectPage((data, liveApi) => {
        Object.assign(DATA, data);
        LIVE = liveApi;
        onConnected(data, liveApi);
        return (patch) => {
          Object.assign(DATA, patch);
          onUpdate(DATA);
        };
      }, 'temrax ui');
      return {
        getData: () => DATA,
        getRouterState: () => ({
          draft: RT_STATE.draft,
          draftFp: RT_STATE.draftFingerprint,
          baseBudget: rtBaseline(DATA.agents).budget,
        }),
        editTimeout: (m) => rtSetField(DATA.agents, 'timeoutMinutes', m),
        drawRouter: () => drawRouter(),
        bannerForNoOp: (resp) => {
          AG_LIVE_SAVED = {
            changed: resp.changed !== false,
            fingerprint: resp.fingerprint,
            delivery: resp.delivery,
            deliverySteps: resp.deliverySteps,
            changes: resp.changes,
            inEffect: resp.inEffect,
          };
          return agSavedBanner();
        },
      };
    })()`,
    {
      document: {
        documentElement: { dataset: {} as Record<string, string> },
        hidden: false,
        activeElement: null,
        getElementById: (id: string) =>
          id === 'live-status'
            ? statusEl
            : { textContent: JSON.stringify(makeSnapshot(initialAgents)) },
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: makeNode,
      },
      location: { hash: `#open=${openCode}`, reload: () => {} },
      history: { replaceState: () => {} },
      sessionStorage: {
        store: new Map<string, string>(),
        getItem(k: string) {
          return this.store.get(k) ?? null;
        },
        setItem(k: string, v: string) {
          this.store.set(k, v);
        },
        removeItem(k: string) {
          this.store.delete(k);
        },
      },
      performance,
      AbortSignal,
      addEventListener: () => {},
      setTimeout: (_cb: () => void, ms: number) => {
        scheduledDelays.push(ms);
        return nextTimerId++;
      },
      clearTimeout: (id: number) => {
        if (id) clearedTimers.push(id);
      },
      setInterval: () => 0,
      requestAnimationFrame: (cb: () => void) => cb(),
      show: () => {},
      standing: () => null,
      addArea: () => {},
      arrow: () => null,
      fetch: async (path: string, init?: RequestInit) => {
        if (path.startsWith('/action/') && typeof init?.body === 'string') {
          const parsed = JSON.parse(init.body) as { generation: number };
          postedActions.push({ path, generation: parsed.generation });
        }
        const headers = new Headers(init?.headers);
        headers.set('origin', origin);
        return realFetch(origin + path, { ...init, headers });
      },
      onConnected: (data: PageData, api: TestLiveApi) => {
        liveState.data = data;
        liveState.api = api;
      },
      onUpdate: (data: PageData) => {
        liveState.data = data;
      },
    },
  );

  const api = liveState.api;
  assert.ok(api);
  assert.ok(scheduledDelays.includes(5_000), 'poll interval must stay 5 seconds');

  // 1. Save on Agents -> watcher bumps server generation while browser timer is still waiting 5s.
  const fp0 = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  const save1 = await api.saveAgents({
    kind: 'set',
    expect: fp0,
    edits: [{ agent: 'worker', models: ['gpt-6.1-sol:high'] }],
    confirmed: true,
  });
  assert.equal(save1.status, 200);
  api.publishAgents(save1.body.agents, save1.body.generation as number);

  // Drain the watcher and publish one post-response collection deterministically so server generation > client generation while file fingerprint stays identical.
  await stopWatcher();
  const fresh = await agentsModel({ repository: project.folder, git }, project.host);
  page.publish(makeSnapshot(fresh));
  const fpAfterSave1 = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  assert.notEqual(fpAfterSave1, fp0);

  // 2. Immediately save on Router with stale client generation -> 409 stale_generation -> immediate refresh (cancels 5s timer) -> basis unchanged -> retries ONCE -> 200!
  const timersClearedBefore = clearedTimers.length;
  const actionsBeforeRouter = postedActions.length;
  const save2 = await api.saveAgents({
    kind: 'set',
    expect: fpAfterSave1,
    timeoutMinutes: 25,
    confirmed: true,
  });
  assert.equal(save2.status, 200, JSON.stringify(save2));
  assert.ok(clearedTimers.length > timersClearedBefore, 'stale_generation must cancel poll timer');
  const routerPosts = postedActions.slice(actionsBeforeRouter);
  assert.equal(routerPosts.length, 2, 'must send initial stale request and exactly one retry');
  assert.ok(routerPosts[1]!.generation > routerPosts[0]!.generation);
  api.publishAgents(save2.body.agents, save2.body.generation as number);

  // Rule 1 banner check: repeating the identical Save with the earlier fingerprint returns 200 changed=false -> "Already saved. Not in effect yet."
  const noopSave = await api.saveAgents({
    kind: 'set',
    expect: fpAfterSave1,
    timeoutMinutes: 25,
    confirmed: true,
  });
  assert.equal(noopSave.status, 200);
  assert.equal(noopSave.body.changed, false);
  const noopBanner = JSON.stringify(vmResult.bannerForNoOp(noopSave.body));
  assert.match(noopBanner, /Already saved\. Not in effect yet\./u);

  // 3. Stage a Router draft, then an external editor modifies temrax.config.json (budget: 22) and watcher publishes new generation.
  // Clicking Save must NOT retry: it refreshes the page to show budget 22, returns 409 refusal, and keeps the Router draft!
  vmResult.editTimeout(35);
  const beforeEditorState = vmResult.getRouterState();
  assert.equal(beforeEditorState.draft?.timeoutMinutes, 35);
  const staleExpect = beforeEditorState.draftFp;
  assert.ok(staleExpect);

  const budgetRes = await project.run(
    'agents',
    'set',
    '--budget',
    '22',
    '--repository',
    project.folder,
  );
  assert.equal(budgetRes.exit, 0, budgetRes.text);
  const afterEditorAgents = await agentsModel({ repository: project.folder, git }, project.host);
  page.publish(makeSnapshot(afterEditorAgents));

  const actionsBeforeRefused = postedActions.length;
  const diskBeforeRefused = readFileSync(cfgPath, 'utf8');
  const refusedSave = await api.saveAgents({
    kind: 'set',
    expect: staleExpect,
    timeoutMinutes: 35,
    confirmed: true,
  });
  assert.equal(refusedSave.status, 409, JSON.stringify(refusedSave));
  assert.equal(refusedSave.body.code, 'config_changed');
  assert.equal(
    postedActions.length - actionsBeforeRefused,
    2,
    'stale_generation retries once so expectedEdit distinguishes already-saved from a foreign change',
  );
  assert.equal(
    readFileSync(cfgPath, 'utf8'),
    diskBeforeRefused,
    'foreign change on disk must never be overwritten by the retry',
  );
  assert.ok(refusedSave.body.agents, 'refusal carries refreshed agents');
  // Page was really updated to show the editor's budget 22, and the Router draft stayed intact!
  const afterRefusalState = vmResult.getRouterState();
  assert.equal(afterRefusalState.baseBudget, 22);
  assert.equal(afterRefusalState.draft?.timeoutMinutes, 35);
  assert.equal(liveState.data?.agents?.report?.workingFolder?.state, 'read');
});

test('c point 7: stale_generation retry keeps agActionBar confirmation/errors on the live bar and never arms a second poll timer', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const agents = await agentsModel({ repository: project.folder, git }, project.host);
  const fp = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  const makeSnap = () => ({
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'c7-bar-and-timer', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents,
  });
  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const liveJs = readFileSync(new URL('live.js', pageDir), 'utf8');
  const uiJs = ['parts.js', 'overview.js', 'router.js', 'agents.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');

  type FakeNode = {
    tag: string;
    attrs: Record<string, string>;
    children: unknown[];
    listeners: Record<string, ((ev?: unknown) => void)[]>;
    disabled: boolean;
    setAttribute(k: string, v: string): void;
    addEventListener(type: string, fn: (ev?: unknown) => void): void;
    append(...items: unknown[]): void;
    replaceChildren(...items: unknown[]): void;
  };
  const makeNode = (tag: string): FakeNode => ({
    tag,
    attrs: {},
    children: [],
    listeners: {},
    disabled: false,
    setAttribute(k, v) {
      this.attrs[k] = v;
      if (k === 'disabled') this.disabled = true;
    },
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    },
    append(...items) {
      this.children.push(...items);
    },
    replaceChildren(...items) {
      this.children = [...items];
    },
  });
  const findNodes = (root: unknown, pred: (n: FakeNode) => boolean): FakeNode[] => {
    const out: FakeNode[] = [];
    const walk = (n: unknown) => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) {
        for (const item of n) walk(item);
        return;
      }
      const node = n as FakeNode;
      if (pred(node)) out.push(node);
      if (Array.isArray(node.children)) for (const c of node.children) walk(c);
    };
    walk(root);
    return out;
  };

  let serverGen = 1;
  let retryOutcome: 'confirm' | 'refusal' | 'double_stale' = 'confirm';
  let holdNextState = false;
  let releaseState: (() => void) | null = null;
  const activeTimers = new Map<number, () => void>();
  let nextTimerId = 1;
  let currentBar: FakeNode | null = null;
  let redrawCount = 0;

  let renderNow: (() => void) | null = null;
  const harness = await runInNewContext(
    `(async () => {
      let LIVE = null;
      ${uiJs};
      ${liveJs};
      function renderBar() {
        const bar = agActionBar({
          commandText: 'temrax agents set --share google:review:base,candidate:no-attachments --expect ' + expectedFp,
          savePayload: {
            kind: 'set',
            expect: expectedFp,
            shares: [{ provider: 'google', operations: ['review'], sides: ['base', 'candidate'], attachments: false }],
          },
          lead: 'Run this command:',
        });
        setBar(bar);
      }
      setRender(renderBar);
      await connectPage((data, liveApi) => {
        Object.assign(DATA, data);
        LIVE = liveApi;
        renderBar();
        return (patch) => {
          Object.assign(DATA, patch);
          onRedraw();
          renderBar();
        };
      }, 'temrax ui');
      return { renderBar, clearFeedback: () => { AG_LIVE_ACTION_FEEDBACK = null; } };
    })()`,
    {
      expectedFp: fp,
      setRender: (fn: () => void) => {
        renderNow = fn;
      },
      document: {
        documentElement: { dataset: {} as Record<string, string> },
        hidden: false,
        activeElement: null,
        getElementById: (id: string) =>
          id === 'live-status' ? { textContent: '' } : { textContent: JSON.stringify(makeSnap()) },
        querySelector: (sel: string) =>
          sel === '[data-confirmation="required"]' && currentBar
            ? (findNodes(currentBar, (n) => n.attrs['data-confirmation'] === 'required')[0] ?? null)
            : null,
        querySelectorAll: () => [],
        createElement: makeNode,
      },
      location: { hash: '', reload: () => {} },
      history: { replaceState: () => {} },
      sessionStorage: {
        getItem: (k: string) => (k === 'temrax-ui' ? 'r'.repeat(43) : null),
        setItem: () => {},
        removeItem: () => {},
      },
      performance,
      AbortSignal,
      addEventListener: () => {},
      setTimeout: (cb: () => void) => {
        const id = nextTimerId++;
        activeTimers.set(id, cb);
        return id;
      },
      clearTimeout: (id: number) => {
        activeTimers.delete(id);
      },
      setInterval: () => 0,
      requestAnimationFrame: (cb: () => void) => cb(),
      show: () => renderNow?.(),
      standing: () => null,
      addArea: () => {},
      arrow: () => null,
      setBar: (bar: FakeNode) => {
        currentBar = bar;
      },
      onRedraw: () => {
        redrawCount += 1;
      },
      fetch: async (path: string, init?: RequestInit) => {
        if (path === '/state') {
          if (holdNextState) {
            holdNextState = false;
            await new Promise<void>((resolve) => {
              releaseState = resolve;
            });
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ generation: serverGen, stale: false, refreshing: false }),
          };
        }
        if (path === '/snapshot') {
          return { ok: true, status: 200, json: async () => makeSnap() };
        }
        if (path === '/action/agents') {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { generation: number };
          if (parsed.generation !== serverGen) {
            return {
              ok: false,
              status: 409,
              json: async () => ({
                ok: false,
                code: 'stale_generation',
                message: 'The page updated. Review the current settings and try again.',
              }),
            };
          }
          if (retryOutcome === 'double_stale') {
            serverGen += 1;
            return {
              ok: false,
              status: 409,
              json: async () => ({
                ok: false,
                code: 'stale_generation',
                message: 'The page updated. Review the current settings and try again.',
              }),
            };
          }
          if (retryOutcome === 'refusal') {
            return {
              ok: false,
              status: 400,
              json: async () => ({
                ok: false,
                code: 'invalid_option',
                message: 'Refused by server.',
              }),
            };
          }
          return {
            ok: false,
            status: 409,
            json: async () => ({
              ok: false,
              code: 'confirmation_required',
              message: 'Confirm this change before saving.',
              warnings: ['Google will newly receive reviews.'],
            }),
          };
        }
        return { ok: false, status: 404, json: async () => null };
      },
    },
  );

  // 1. Overlapping scheduled poll + stale_generation retry requiring confirmation:
  // confirmation dialog must appear on the CURRENT attached bar and activeTimers.size must stay 1.
  assert.equal(activeTimers.size, 1);
  const firstEntry = [...activeTimers.entries()][0]!;
  const [firstTimerId, pollCb] = firstEntry;
  activeTimers.delete(firstTimerId);
  holdNextState = true;
  pollCb();
  await new Promise((r) => setImmediate(r));
  assert.ok(releaseState, 'scheduled poll must be in flight on /state');

  serverGen = 2;
  retryOutcome = 'confirm';
  const saveBtn1 = findNodes(currentBar, (n) => n.attrs['data-live-action'] === 'save')[0]!;
  assert.ok(saveBtn1);
  const redrawsBefore = redrawCount;
  for (const fn of saveBtn1.listeners.click ?? []) fn();
  await new Promise((r) => setImmediate(r));
  // Release the held /state read so both the overlapping poll and refreshNow complete.
  (releaseState as (() => void) | null)?.();
  releaseState = null;
  for (let i = 0; i < 15; i += 1) await new Promise((r) => setImmediate(r));

  assert.equal(
    redrawCount,
    redrawsBefore,
    'bar must not be detached mid-action before confirmation renders',
  );
  const confirmBox = findNodes(currentBar, (n) => n.attrs['data-confirmation'] === 'required')[0];
  assert.ok(confirmBox, 'confirmation dialog must be visible on the live attached bar after retry');
  assert.equal(
    activeTimers.size,
    1,
    `overlapping poll and refreshNow must leave exactly one poll timer, got ${activeTimers.size}`,
  );

  // 2. Ordinary 400 refusal after stale_generation retry renders visibly on the live bar.
  harness.clearFeedback();
  harness.renderBar();
  serverGen = 3;
  retryOutcome = 'refusal';
  const saveBtn2 = findNodes(currentBar, (n) => n.attrs['data-live-action'] === 'save')[0]!;
  for (const fn of saveBtn2.listeners.click ?? []) fn();
  for (let i = 0; i < 15; i += 1) await new Promise((r) => setImmediate(r));
  assert.match(JSON.stringify(currentBar), /Refused by server\./u);
  assert.equal(activeTimers.size, 1);

  // 3. Second stale_generation on retry stops after 1 repeat and renders visibly on the live bar.
  harness.clearFeedback();
  harness.renderBar();
  serverGen = 4;
  retryOutcome = 'double_stale';
  const saveBtn3 = findNodes(currentBar, (n) => n.attrs['data-live-action'] === 'save')[0]!;
  for (const fn of saveBtn3.listeners.click ?? []) fn();
  for (let i = 0; i < 15; i += 1) await new Promise((r) => setImmediate(r));
  assert.match(
    JSON.stringify(currentBar),
    /The page updated\. Review the current settings and try again\./u,
  );
  assert.equal(activeTimers.size, 1);
});

test('Save action feedback survives concurrent Look up again redraws in both arrival orders (confirm and refusal)', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const agents = await agentsModel({ repository: project.folder, git }, project.host);
  const fp = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const uiJs = ['parts.js', 'overview.js', 'agents.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');

  const makeNode = (tag: string) => ({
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
  });

  const findNodes = (
    root: unknown,
    pred: (n: Record<string, unknown>) => boolean,
  ): Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = [];
    const walk = (n: unknown) => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) {
        for (const item of n) walk(item);
        return;
      }
      const rec = n as Record<string, unknown>;
      if (pred(rec)) out.push(rec);
      if (Array.isArray(rec.children)) for (const c of rec.children) walk(c);
    };
    walk(root);
    return out;
  };

  for (const order of ['refresh-first', 'save-first'] as const) {
    for (const outcome of ['confirm', 'refusal'] as const) {
      let currentBar: ReturnType<typeof makeNode> | null = null;
      let resolveSave!: (res: unknown) => void;
      let resolveRefresh!: (res: unknown) => void;
      const doc = {
        getElementById: () => ({
          textContent: JSON.stringify({
            project: { name: 'save-order' },
            journal: { state: 'collected' },
            cost: null,
            agents,
          }),
        }),
        createElement: makeNode,
      };
      const renderHolder: { fn: (() => void) | null } = { fn: null };
      const vm = runInNewContext(
        `${uiJs};
        function drawBar() {
          const bar = agActionBar({
            commandText: 'temrax agents set --share google:review:base,candidate:no-attachments --expect ' + expectedFp,
            savePayload: { kind: 'set', expect: expectedFp, shares: [] },
            lead: 'Run this command:',
          });
          setBar(bar);
        }
        setRender(drawBar);
        drawBar();
        ({
          startRefresh: () => agRunModelsRefresh(),
          drawBar,
        })`,
        {
          expectedFp: fp,
          document: doc,
          setBar: (b: ReturnType<typeof makeNode>) => {
            currentBar = b;
          },
          setRender: (fn: () => void) => {
            renderHolder.fn = fn;
          },
          show: () => renderHolder.fn?.(),
          LIVE: {
            isConnected: () => true,
            saveAgents: () =>
              new Promise((resolve) => {
                resolveSave = resolve;
              }),
            refreshModels: () =>
              new Promise((resolve) => {
                resolveRefresh = resolve;
              }),
            publishAgents: () => renderHolder.fn?.(),
            flushPending: () => {},
          },
        },
      );

      // Start both "Look up again" and Save concurrently.
      const refreshPromise = vm.startRefresh();
      const saveBtn = findNodes(
        currentBar,
        (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save',
      )[0] as { listeners: Record<string, (() => void)[]> };
      for (const fn of saveBtn.listeners.click ?? []) fn();
      await new Promise((r) => setImmediate(r));

      const saveResponse =
        outcome === 'confirm'
          ? {
              status: 409,
              body: {
                ok: false,
                code: 'confirmation_required',
                message: 'Confirm this change before saving.',
                warnings: ['Google will newly receive reviews.'],
              },
            }
          : {
              status: 400,
              body: { ok: false, code: 'invalid_option', message: 'Save refused cleanly.' },
            };
      const refreshResponse = {
        status: 200,
        body: { ok: true, generation: 2, results: [], agents },
      };

      if (order === 'refresh-first') {
        resolveRefresh(refreshResponse);
        await refreshPromise;
        // During in-flight Save after refresh redraw, current bar still shows Saving…
        assert.match(JSON.stringify(currentBar), /Saving…/u, `${order}/${outcome}`);
        resolveSave(saveResponse);
        for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
      } else {
        resolveSave(saveResponse);
        for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
        resolveRefresh(refreshResponse);
        await refreshPromise;
      }

      const rendered = JSON.stringify(currentBar);
      if (outcome === 'confirm') {
        assert.match(rendered, /Confirm this change before saving\./u, `${order}/${outcome}`);
        assert.match(rendered, /Confirm and save/u, `${order}/${outcome}`);
      } else {
        assert.match(rendered, /Save refused cleanly\./u, `${order}/${outcome}`);
      }
    }
  }
});

test('c pre2-1: workingDeliverySteps uses the single isFirstSetup rule across the 2x2x4 setup x mode x git-state table', async (t) => {
  const runGit = (folder: string, ...args: string[]) =>
    execFileSync(
      git,
      [
        '-C',
        folder,
        '-c',
        'user.name=Example',
        '-c',
        'user.email=e@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { encoding: 'utf8', stdio: 'pipe' },
    );

  const states = ['uncommitted', 'committed-branch', 'committed-default', 'pushed'] as const;
  for (const setUp of [true, false] as const) {
    for (const mode of ['verify', 'review'] as const) {
      for (const gitState of states) {
        const label = `setUp=${setUp} mode=${mode} gitState=${gitState}`;
        const project = makeProject(t, verifyOnly);
        const cfgPath = join(project.folder, 'temrax.config.json');
        const bare = join(project.root, `origin-${setUp}-${mode}-${gitState}.git`);
        execFileSync(git, ['init', '--bare', bare], { stdio: 'pipe' });
        runGit(project.folder, 'branch', '-M', 'main');
        runGit(project.folder, 'remote', 'set-url', 'origin', bare);

        if (!setUp) {
          // Remove temrax.config.json from origin/main so the project is not set up yet.
          runGit(project.folder, 'rm', 'temrax.config.json');
          writeFileSync(join(project.folder, 'README.md'), 'demo\n', 'utf8');
          runGit(project.folder, 'add', 'README.md');
          runGit(project.folder, 'commit', '-m', 'Initial code without Temrax');
        } else if (mode === 'review') {
          const applyRes = await project.run(
            'agents',
            'apply',
            '--setup',
            'review',
            '--writers',
            'claude',
            '--repository',
            project.folder,
          );
          assert.equal(applyRes.exit, 0, `${label}: ${applyRes.text}`);
          runGit(project.folder, 'add', 'temrax.config.json');
          runGit(project.folder, 'commit', '-m', 'Enable review');
        }
        runGit(project.folder, 'push', '-u', 'origin', 'main');
        runGit(project.folder, 'remote', 'set-head', 'origin', 'main');

        // Prepare the working temrax.config.json change.
        if (!setUp) {
          writeFileSync(cfgPath, `${JSON.stringify(verifyOnly, null, 2)}\n`, 'utf8');
          if (mode === 'review') {
            const applyRes = await project.run(
              'agents',
              'apply',
              '--setup',
              'review',
              '--writers',
              'claude',
              '--repository',
              project.folder,
            );
            assert.equal(applyRes.exit, 0, `${label}: ${applyRes.text}`);
          } else {
            const setRes = await project.run(
              'agents',
              'set',
              '--timeout',
              '25',
              '--repository',
              project.folder,
            );
            assert.equal(setRes.exit, 0, `${label}: ${setRes.text}`);
          }
        } else {
          const setRes = await project.run(
            'agents',
            'set',
            '--timeout',
            '25',
            '--repository',
            project.folder,
          );
          assert.equal(setRes.exit, 0, `${label}: ${setRes.text}`);
        }

        if (gitState === 'committed-default') {
          runGit(project.folder, 'add', 'temrax.config.json');
          runGit(project.folder, 'commit', '-m', 'Commit settings on default branch');
        } else if (gitState === 'committed-branch' || gitState === 'pushed') {
          runGit(project.folder, 'switch', '-c', 'temrax/edit-table');
          runGit(project.folder, 'add', 'temrax.config.json');
          runGit(project.folder, 'commit', '-m', 'Commit settings on feature branch');
          if (gitState === 'pushed') {
            runGit(project.folder, 'push', '-u', 'origin', 'temrax/edit-table');
          }
        }

        const model = await agentsModel({ repository: project.folder, git }, project.host);
        const steps = model.workingDelivery ?? [];
        const cmds = steps.filter((s) => s.kind === 'command').map((s) => s.text);
        const allText = steps.map((s) => s.text).join('\n');

        if (setUp) {
          // Already configured (verify-only OR review): MUST route through temrax deliver, NEVER bare `git push` to default branch!
          assert.ok(
            cmds.includes('temrax deliver'),
            `${label}: expected temrax deliver, got ${allText}`,
          );
          assert.equal(
            cmds.includes('git push'),
            false,
            `${label}: must never print bare git push to default branch, got ${allText}`,
          );
          if (gitState === 'uncommitted') {
            assert.ok(
              cmds.some((c) => c.startsWith('git switch -c ')),
              `${label}: ${allText}`,
            );
            assert.ok(cmds.includes('git add temrax.config.json'), `${label}: ${allText}`);
            assert.ok(
              cmds.some((c) => c.startsWith('git commit ')),
              `${label}: ${allText}`,
            );
            assert.ok(
              cmds.some((c) => c.startsWith('git push -u origin ')),
              `${label}: ${allText}`,
            );
          } else if (gitState === 'committed-default') {
            assert.ok(
              cmds.some((c) => c.startsWith('git switch -c ')),
              `${label}: ${allText}`,
            );
            assert.equal(
              cmds.includes('git add temrax.config.json'),
              false,
              `${label}: ${allText}`,
            );
            assert.equal(
              cmds.some((c) => c.startsWith('git commit ')),
              false,
              `${label}: ${allText}`,
            );
            assert.ok(
              cmds.some((c) => c.startsWith('git push -u origin ')),
              `${label}: ${allText}`,
            );
          } else if (gitState === 'committed-branch') {
            assert.equal(
              cmds.some((c) => c.startsWith('git switch -c ')),
              false,
              `${label}: ${allText}`,
            );
            assert.equal(
              cmds.includes('git add temrax.config.json'),
              false,
              `${label}: ${allText}`,
            );
            assert.equal(
              cmds.some((c) => c.startsWith('git commit ')),
              false,
              `${label}: ${allText}`,
            );
            assert.ok(
              cmds.includes('git push -u origin temrax/edit-table'),
              `${label}: ${allText}`,
            );
          } else {
            // pushed
            assert.equal(
              cmds.some((c) => c.startsWith('git switch -c ')),
              false,
              `${label}: ${allText}`,
            );
            assert.equal(
              cmds.includes('git add temrax.config.json'),
              false,
              `${label}: ${allText}`,
            );
            assert.equal(
              cmds.some((c) => c.startsWith('git commit ')),
              false,
              `${label}: ${allText}`,
            );
            assert.equal(
              cmds.some((c) => c.startsWith('git push')),
              false,
              `${label}: ${allText}`,
            );
          }
        } else if (gitState === 'uncommitted') {
          // First-time uncommitted setup goes to default branch directly, matching CLI.
          assert.ok(
            cmds.some((c) => c.startsWith('git add ')),
            `${label}: ${allText}`,
          );
          assert.ok(
            cmds.some((c) => c.includes('Set up Temrax')),
            `${label}: ${allText}`,
          );
          assert.ok(cmds.includes('git push'), `${label}: ${allText}`);
        } else {
          // Setup committed locally or on a branch while origin/main has no config yet: matches CLI wait/missing.
          assert.match(
            allText,
            /Bring the setup commit with temrax\.config\.json to origin\/main first\./u,
            `${label}: ${allText}`,
          );
          assert.equal(cmds.length, 0, `${label}: ${allText}`);
        }
      }
    }
  }

  // Committed first setup in a repository with NO origin remote must use X's no-origin guidance, never `git fetch origin`.
  {
    const project = makeProject(t, verifyOnly);
    const model = await agentsModel({ repository: project.folder, git }, project.host);
    const steps = model.workingDelivery ?? [];
    const allText = steps.map((s) => s.text).join('\n');
    const cmds = steps.filter((s) => s.kind === 'command').map((s) => s.text);
    assert.doesNotMatch(allText, /git fetch origin/u, allText);
    assert.doesNotMatch(allText, /git remote set-head/u, allText);
    assert.equal(cmds.length, 0, allText);
  }
});

test('c pre2-2: invalid or broken temrax.config.json on disk returns 409 config_changed with fresh refused state and keeps draft, while deletion stays 400', async (t) => {
  const openSession = async (project: ReturnType<typeof makeProject>) => {
    const initialAgents = await agentsModel({ repository: project.folder, git }, project.host);
    const page = await startLivePage(
      liveShell(),
      undefined,
      liveActionsFor(project.host, project.folder, git),
    );
    t.after(() => page.stop());
    page.publish({
      format: 'temrax-ui/1',
      generatedAt: '2030-01-01T00:00:00.000Z',
      project: { name: 'pre2-invalid', github: null },
      journal: { state: 'collected', code: null, message: null, lastCollection: null },
      overview: null,
      cost: null,
      agents: initialAgents,
    });
    const url = new URL(page.address);
    const origin = url.origin;
    const code = url.hash.slice('#open='.length);
    const headers = { origin, 'content-type': 'application/json' };
    const { right } = (await (
      await fetch(origin + '/open', { method: 'POST', headers, body: JSON.stringify({ code }) })
    ).json()) as { right: string };
    const auth = { ...headers, authorization: 'Bearer ' + right };
    const s0 = (await (
      await fetch(origin + '/state', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ since: 0 }),
      })
    ).json()) as { generation: number };
    const fp0 = fingerprintOf(readFileSync(join(project.folder, 'temrax.config.json'), 'utf8'));
    return { page, origin, auth, generation: s0.generation, fp0, initialAgents };
  };

  // 1. Valid JSON with invalid config content (schemaVersion 9999 / invalid field) and broken JSON -> 409 config_changed with refused workingFolder and no usable fingerprint.
  for (const [label, content, kind] of [
    ['invalid-schema-set', '{"schemaVersion":9999}\n', 'set'],
    ['invalid-schema-apply', '{"schemaVersion":9999}\n', 'apply'],
    ['invalid-content-set', '{"schemaVersion":7,"router":{"timeoutMs":"bad"}}\n', 'set'],
    ['broken-json-set', '{ broken json\n', 'set'],
  ] as const) {
    const project = makeProject(t, verifyOnly);
    const live = await openSession(project);
    writeFileSync(join(project.folder, 'temrax.config.json'), content, 'utf8');

    const payload =
      kind === 'apply'
        ? { kind: 'apply', expect: live.fp0, setup: 'verify', confirmed: true }
        : { kind: 'set', expect: live.fp0, timeoutMinutes: 25, confirmed: true };
    const res = await fetch(live.origin + '/action/agents', {
      method: 'POST',
      headers: live.auth,
      body: JSON.stringify({ generation: live.generation, payload }),
    });
    assert.equal(res.status, 409, `${label}: expected 409`);
    const body = (await res.json()) as {
      ok: boolean;
      code: string;
      generation: number;
      agents?: PageData['agents'];
    };
    assert.equal(body.ok, false, label);
    assert.equal(body.code, 'config_changed', label);
    assert.ok(body.generation > live.generation, `${label}: expected fresh generation`);
    assert.equal(body.agents?.report.workingFolder.state, 'refused', label);
    assert.equal(
      'fingerprint' in (body.agents?.report.workingFolder ?? {}),
      false,
      `${label}: refused reading must have no usable fingerprint`,
    );

    // Also verify Router UI keeps draft intact, clears usable fingerprint, and shows refused note.
    if (label === 'invalid-schema-set') {
      const pageDir = new URL('../src/ui/page/', import.meta.url);
      const source = ['parts.js', 'overview.js', 'router.js', 'agents.js']
        .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
        .join('\n');
      const makeNode = (tag: string) => ({
        tag,
        attrs: {} as Record<string, string>,
        children: [] as unknown[],
        setAttribute(k: string, v: string) {
          this.attrs[k] = v;
        },
        addEventListener() {},
        append(...items: unknown[]) {
          this.children.push(...items);
        },
        replaceChildren(...items: unknown[]) {
          this.children = [...items];
        },
      });
      const textOf = (n: unknown): string => {
        if (typeof n === 'string') return n;
        if (Array.isArray(n)) return n.map(textOf).join(' ');
        if (!n || typeof n !== 'object') return '';
        return textOf((n as { children?: unknown[] }).children ?? []);
      };
      const uiCheck = runInNewContext(
        `${source};
        rtSetField(DATA.agents, 'timeoutMinutes', 25);
        DATA.agents = freshAgents;
        RT_STATE.draftFingerprint = freshAgents.report.workingFolder.state === 'read' ? freshAgents.report.workingFolder.fingerprint : null;
        const routerNodes = drawRouter();
        ({
          draft: RT_STATE.draft,
          draftFp: RT_STATE.draftFingerprint,
          routerText: textOf(routerNodes),
        })`,
        {
          document: {
            getElementById: () => ({
              textContent: JSON.stringify({
                generatedAt: '2030-01-01T00:00:00.000Z',
                project: { name: 'pre2-router-refused' },
                journal: { state: 'collected' },
                cost: null,
                agents: live.initialAgents,
              }),
            }),
            createElement: makeNode,
          },
          show: () => {},
          standing: () => null,
          addArea: () => {},
          arrow: () => null,
          LIVE: { isConnected: () => true, saveAgents: async () => ({ status: 409, body: {} }) },
          freshAgents: body.agents,
          textOf,
        },
      ) as {
        draft: { timeoutMinutes?: number } | null;
        draftFp: string | null;
        routerText: string;
      };
      assert.equal(uiCheck.draft?.timeoutMinutes, 25, 'Router draft must stay');
      assert.equal(uiCheck.draftFp, null, 'Refused file must leave no usable draftFingerprint');
      assert.match(uiCheck.routerText, /refused|not available/iu);
    }
  }

  // 2. Valid control (`{"schemaVersion":7}`) -> 409 config_changed with readable workingFolder and usable fingerprint.
  {
    const project = makeProject(t, verifyOnly);
    const live = await openSession(project);
    writeFileSync(join(project.folder, 'temrax.config.json'), '{"schemaVersion":7}\n', 'utf8');
    const res = await fetch(live.origin + '/action/agents', {
      method: 'POST',
      headers: live.auth,
      body: JSON.stringify({
        generation: live.generation,
        payload: { kind: 'set', expect: live.fp0, timeoutMinutes: 25, confirmed: true },
      }),
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as {
      code: string;
      agents?: PageData['agents'];
    };
    assert.equal(body.code, 'config_changed');
    assert.equal(body.agents?.report.workingFolder.state, 'read');
    assert.match(
      body.agents?.report.workingFolder.state === 'read'
        ? body.agents.report.workingFolder.fingerprint
        : '',
      /^[0-9a-f]{12}$/u,
    );
  }

  // 3. Deleted temrax.config.json stays 400 config_refused.
  {
    const project = makeProject(t, verifyOnly);
    const live = await openSession(project);
    rmSync(join(project.folder, 'temrax.config.json'));
    const res = await fetch(live.origin + '/action/agents', {
      method: 'POST',
      headers: live.auth,
      body: JSON.stringify({
        generation: live.generation,
        payload: { kind: 'set', expect: live.fp0, timeoutMinutes: 25, confirmed: true },
      }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { code: string };
    assert.equal(body.code, 'config_refused');
  }
});

test('c agentsEpoch: a held collection started before a Save keeps its figures without regressing agents, both after Save and while Save is in flight', async (t) => {
  // Part A: held collection finishes AFTER Save completes (`startedAgentsEpoch < agentsEpoch`).
  {
    const project = makeProject(t, verifyOnly);
    const initialAgents = await agentsModel({ repository: project.folder, git }, project.host);
    const fp0 = fingerprintOf(readFileSync(join(project.folder, 'temrax.config.json'), 'utf8'));
    const page = await startLivePage(
      liveShell(),
      undefined,
      liveActionsFor(project.host, project.folder, git),
    );
    t.after(() => page.stop());

    const baseSnap = (
      projectName: string,
      agents: PageData['agents'],
      cost: PageData['cost'] = null,
    ): PageData => ({
      format: 'temrax-ui/1',
      generatedAt: '2030-01-01T00:00:00.000Z',
      project: { name: projectName, github: null },
      journal: { state: 'collected', code: null, message: null, lastCollection: null },
      overview: null,
      cost,
      agents,
    });
    page.publish(baseSnap('before-save', initialAgents));

    const url = new URL(page.address);
    const origin = url.origin;
    const code = url.hash.slice('#open='.length);
    const headers = { origin, 'content-type': 'application/json' };
    const { right } = (await (
      await fetch(origin + '/open', { method: 'POST', headers, body: JSON.stringify({ code }) })
    ).json()) as { right: string };
    const auth = { ...headers, authorization: 'Bearer ' + right };
    const s0 = (await (
      await fetch(origin + '/state', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ since: 0 }),
      })
    ).json()) as { generation: number };
    assert.equal(s0.generation, 1);

    // Simulate watchPublications starting a Worker collection before Save.
    const collectEpoch = page.agentsEpoch?.();
    assert.equal(collectEpoch, 0, 'startLivePage must expose initial agentsEpoch === 0');

    // User saves while the Worker collection is held in flight.
    const save1 = await fetch(origin + '/action/agents', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        generation: 1,
        payload: { kind: 'set', expect: fp0, timeoutMinutes: 25, confirmed: true },
      }),
    });
    assert.equal(save1.status, 200);
    const save1Body = (await save1.json()) as { generation: number; agents: PageData['agents'] };
    assert.equal(save1Body.generation, 2);
    const fp1 = fingerprintOf(readFileSync(join(project.folder, 'temrax.config.json'), 'utf8'));
    assert.notEqual(fp1, fp0);
    assert.equal(
      save1Body.agents?.report.workingFolder.state === 'read'
        ? save1Body.agents.report.workingFolder.fingerprint
        : null,
      fp1,
    );

    // Now the older held collection finishes with fresh figures + stale pre-Save agents (fp0).
    const freshCost = {
      schemaVersion: 1,
      observedAt: '2030-01-01T00:05:00.000Z',
      outcomes: [],
      runs: [],
      totals: { usd: 1.25, tokens: 4200, runs: 1 },
    } as unknown as PageData['cost'];
    const staleCollection = baseSnap('fresh-figures', initialAgents, freshCost);
    const preserved = page.publish(staleCollection, undefined, collectEpoch);
    assert.equal(preserved, true, 'stale collection must report preservedAgents === true');

    // Figures are adopted on gen 3 while agents stays at fp1 (timeoutMinutes 25).
    const s3 = (await (
      await fetch(origin + '/state', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ since: 2 }),
      })
    ).json()) as { generation: number; overview?: PageData };
    assert.equal(s3.generation, 3);
    assert.equal(s3.overview?.project.name, 'fresh-figures');
    assert.equal(
      s3.overview?.agents?.report.workingFolder.state === 'read'
        ? s3.overview.agents.report.workingFolder.fingerprint
        : null,
      fp1,
    );
    assert.equal(
      s3.overview?.agents?.report.workingFolder.state === 'read'
        ? s3.overview.agents.report.workingFolder.matrix.limits.timeoutMs
        : null,
      25 * 60_000,
    );

    const snap3 = (await (
      await fetch(origin + '/snapshot', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ generation: 3 }),
      })
    ).json()) as PageData;
    assert.equal(snap3.project.name, 'fresh-figures');
    assert.deepEqual(snap3.cost, freshCost);
    assert.equal(
      snap3.agents?.report.workingFolder.state === 'read'
        ? snap3.agents.report.workingFolder.fingerprint
        : null,
      fp1,
    );

    // Encoded full payload with stale agents also preserves fp1 without dropping full cost.
    const fullEncoded = Buffer.from(
      JSON.stringify(baseSnap('encoded-figures', initialAgents, freshCost)),
    );
    const overviewOnly = baseSnap('encoded-figures', initialAgents, null);
    assert.equal(page.publish(overviewOnly, fullEncoded, collectEpoch), true);
    const snap4 = (await (
      await fetch(origin + '/snapshot', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ generation: 4 }),
      })
    ).json()) as PageData;
    assert.equal(snap4.project.name, 'encoded-figures');
    assert.deepEqual(snap4.cost, freshCost);
    assert.equal(
      snap4.agents?.report.workingFolder.state === 'read'
        ? snap4.agents.report.workingFolder.fingerprint
        : null,
      fp1,
    );

    // Immediate next Save from gen 2 hits 409 stale_generation, refreshes gen 4, sees unchanged fp1, and retries cleanly.
    const staleSave = await fetch(origin + '/action/agents', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        generation: 2,
        payload: { kind: 'set', expect: fp1, timeoutMinutes: 30, confirmed: true },
      }),
    });
    assert.equal(staleSave.status, 409);
    const staleBody = (await staleSave.json()) as { code: string };
    assert.equal(staleBody.code, 'stale_generation');

    const retrySave = await fetch(origin + '/action/agents', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        generation: 4,
        payload: { kind: 'set', expect: fp1, timeoutMinutes: 30, confirmed: true },
      }),
    });
    assert.equal(retrySave.status, 200);
    const retryBody = (await retrySave.json()) as {
      generation: number;
      agents: PageData['agents'];
    };
    assert.equal(retryBody.generation, 5);
    assert.equal(
      retryBody.agents?.report.workingFolder.state === 'read'
        ? retryBody.agents.report.workingFolder.matrix.limits.timeoutMs
        : null,
      30 * 60_000,
    );

    // A follow-up collection started at the current agentsEpoch publishes normally (`preserved === false`).
    const currentEpoch = page.agentsEpoch?.();
    assert.equal(currentEpoch, 2);
    const freshAgents = await agentsModel({ repository: project.folder, git }, project.host);
    const preservedFresh = page.publish(
      baseSnap('caught-up-figures', freshAgents, freshCost),
      undefined,
      currentEpoch,
    );
    assert.equal(preservedFresh, false);
  }

  // Part B: held collection finishes WHILE Save is still in flight (`actionInFlight > 0`).
  {
    const project = makeProject(t, verifyOnly);
    const initialAgents = await agentsModel({ repository: project.folder, git }, project.host);
    assert.equal(initialAgents.report.workingFolder.state, 'read');
    const ancientAgents: NonNullable<PageData['agents']> = {
      ...initialAgents,
      report: {
        ...initialAgents.report,
        workingFolder: {
          ...initialAgents.report.workingFolder,
          fingerprint: 'aaaaaaaaaaaa',
        },
      },
    };
    const savedAgents: NonNullable<PageData['agents']> = {
      ...initialAgents,
      report: {
        ...initialAgents.report,
        workingFolder: {
          ...initialAgents.report.workingFolder,
          fingerprint: 'bbbbbbbbbbbb',
        },
      },
    };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const page = await startLivePage(liveShell(), undefined, {
      async saveAgents() {
        entered.resolve();
        await release.promise;
        return {
          status: 200,
          body: { ok: true, agents: savedAgents },
          nextAgents: savedAgents,
        };
      },
    });
    t.after(() => page.stop());

    const makeSnap = (name: string, agents: PageData['agents']): PageData => ({
      format: 'temrax-ui/1',
      generatedAt: '2030-01-01T00:00:00.000Z',
      project: { name, github: null },
      journal: { state: 'collected', code: null, message: null, lastCollection: null },
      overview: null,
      cost: null,
      agents,
    });
    page.publish(makeSnap('initial', initialAgents));

    const url = new URL(page.address);
    const origin = url.origin;
    const code = url.hash.slice('#open='.length);
    const headers = { origin, 'content-type': 'application/json' };
    const { right } = (await (
      await fetch(origin + '/open', { method: 'POST', headers, body: JSON.stringify({ code }) })
    ).json()) as { right: string };
    const auth = { ...headers, authorization: 'Bearer ' + right };
    await fetch(origin + '/state', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ since: 0 }),
    });

    const collectEpoch = page.agentsEpoch?.();
    assert.equal(collectEpoch, 0);

    const savePromise = fetch(origin + '/action/agents', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ generation: 1, payload: { kind: 'set' } }),
    });
    await entered.promise;

    // Collection finishes while Save is still in flight (agentsEpoch is still 0, actionInFlight === 1).
    const preserved = page.publish(
      makeSnap('in-flight-figures', ancientAgents),
      undefined,
      collectEpoch,
    );
    assert.equal(preserved, true);

    const snap2 = (await (
      await fetch(origin + '/snapshot', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ generation: 2 }),
      })
    ).json()) as PageData;
    assert.equal(snap2.project.name, 'in-flight-figures');
    assert.notEqual(
      snap2.agents?.report.workingFolder.state === 'read'
        ? snap2.agents.report.workingFolder.fingerprint
        : null,
      'aaaaaaaaaaaa',
    );

    release.resolve();
    const saveRes = await savePromise;
    assert.equal(saveRes.status, 200);
    const saveBody = (await saveRes.json()) as { generation: number };
    assert.equal(saveBody.generation, 3);

    const snap3 = (await (
      await fetch(origin + '/snapshot', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ generation: 3 }),
      })
    ).json()) as PageData;
    assert.equal(snap3.project.name, 'in-flight-figures');
    assert.equal(
      snap3.agents?.report.workingFolder.state === 'read'
        ? snap3.agents.report.workingFolder.fingerprint
        : null,
      'bbbbbbbbbbbb',
    );
  }
});

test('c P108: dropped/truncated action answers and keep-alive replays read state and retry once to show Already saved without disconnecting, while unreachable state reconnects and keeps draft', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const initialAgents = await agentsModel({ repository: project.folder, git }, project.host);
  const makeSnap = (agents: PageData['agents']): PageData => ({
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'p108-project', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents,
  });
  const page = await startLivePage(
    liveShell(),
    undefined,
    liveActionsFor(project.host, project.folder, git),
  );
  t.after(() => page.stop());
  page.publish(makeSnap(initialAgents));

  const url = new URL(page.address);
  const origin = url.origin;
  const openCode = url.hash.slice('#open='.length);
  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const liveJs = readFileSync(new URL('live.js', pageDir), 'utf8');
  const uiJs = ['parts.js', 'overview.js', 'router.js', 'agents.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');

  const realFetch = globalThis.fetch;
  const statusEl = { textContent: '' };
  const docEl = { dataset: {} as Record<string, string> };
  const activeTimers = new Map<number, { cb: () => void; ms: number }>();
  let nextTimerId = 1;
  let nowMs = 1_000;
  type FaultMode =
    | 'none'
    | 'drop_after_write'
    | 'truncate_after_write'
    | 'replay_409_after_write'
    | 'all_down'
    | 'always_drop_action'
    | 'stall_state_16s';
  let faultMode: FaultMode = 'none';
  let actionPosts = 0;

  type HarnessApi = {
    isConnected: () => boolean;
    saveAgents: (p: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
    publishAgents: (a: unknown, g: number) => void;
  };
  let liveApiRef: HarnessApi | null = null;
  const makeNode = (tag: string) => ({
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
  });

  const harness = await runInNewContext(
    `(async () => {
      let LIVE = null;
      ${uiJs};
      ${liveJs};
      await connectPage((data, liveApi) => {
        Object.assign(DATA, data);
        LIVE = liveApi;
        onConnected(liveApi);
        return (patch) => {
          Object.assign(DATA, patch);
        };
      }, 'temrax ui');
      return {
        editTimeout: (m) => rtSetField(DATA.agents, 'timeoutMinutes', m),
        getDraft: () => RT_STATE.draft,
        bannerFor: (resp) => {
          AG_LIVE_SAVED = {
            changed: resp.changed !== false,
            fingerprint: resp.fingerprint,
            delivery: resp.delivery,
            deliverySteps: resp.deliverySteps,
            changes: resp.changes,
            inEffect: resp.inEffect,
          };
          return JSON.stringify(agSavedBanner());
        },
      };
    })()`,
    {
      document: {
        documentElement: docEl,
        hidden: false,
        activeElement: null,
        getElementById: (id: string) =>
          id === 'live-status'
            ? statusEl
            : { textContent: JSON.stringify(makeSnap(initialAgents)) },
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: makeNode,
      },
      location: { hash: `#open=${openCode}`, reload: () => {} },
      history: { replaceState: () => {} },
      sessionStorage: {
        store: new Map<string, string>(),
        getItem(k: string) {
          return this.store.get(k) ?? null;
        },
        setItem(k: string, v: string) {
          this.store.set(k, v);
        },
        removeItem(k: string) {
          this.store.delete(k);
        },
      },
      performance: { now: () => nowMs },
      AbortSignal,
      addEventListener: () => {},
      setTimeout: (cb: () => void, ms: number) => {
        const id = nextTimerId++;
        activeTimers.set(id, { cb, ms });
        return id;
      },
      clearTimeout: (id: number) => {
        activeTimers.delete(id);
      },
      setInterval: () => 0,
      requestAnimationFrame: (cb: () => void) => cb(),
      show: () => {},
      standing: () => null,
      addArea: () => {},
      arrow: () => null,
      onConnected: (api: HarnessApi) => {
        liveApiRef = api;
      },
      fetch: async (path: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set('origin', origin);
        if (path === '/state' && faultMode === 'stall_state_16s') {
          faultMode = 'none';
          nowMs += 16_000;
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }
        if (faultMode === 'all_down') {
          if (path === '/action/agents') actionPosts += 1;
          throw new TypeError('Failed to fetch');
        }
        if (path === '/action/agents') {
          actionPosts += 1;
          if (faultMode === 'always_drop_action') {
            throw new TypeError('Failed to fetch');
          }
          if (faultMode === 'drop_after_write') {
            faultMode = 'none';
            const realRes = await realFetch(origin + path, { ...init, headers });
            assert.equal(realRes.status, 200);
            throw new TypeError('Failed to fetch');
          }
          if (faultMode === 'truncate_after_write') {
            faultMode = 'none';
            const realRes = await realFetch(origin + path, { ...init, headers });
            assert.equal(realRes.status, 200);
            return {
              ok: true,
              status: 200,
              json: async () => {
                throw new SyntaxError('Unexpected end of JSON input');
              },
            };
          }
          if (faultMode === 'replay_409_after_write') {
            faultMode = 'none';
            // Simulate first POST writing disk & bumping gen, then Chrome replaying the exact same POST over a broken keep-alive socket!
            const firstRes = await realFetch(origin + path, { ...init, headers });
            assert.equal(firstRes.status, 200);
            return realFetch(origin + path, { ...init, headers });
          }
        }
        return realFetch(origin + path, { ...init, headers });
      },
    },
  );

  const api = liveApiRef!;
  assert.ok(api && api.isConnected());

  // 1. S4b (F2 second half): TCP drop after HTTP 200 disk write -> reads state, retries ONCE, returns 200 Already saved + delivery steps, never disconnects.
  const fp0 = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  actionPosts = 0;
  faultMode = 'drop_after_write';
  const s4b = await api.saveAgents({
    kind: 'set',
    expect: fp0,
    timeoutMinutes: 25,
    confirmed: true,
  });
  assert.equal(s4b.status, 200, JSON.stringify(s4b));
  assert.equal(s4b.body.ok, true);
  assert.equal(s4b.body.changed, false);
  assert.equal(actionPosts, 2);
  assert.equal(api.isConnected(), true);
  assert.equal(docEl.dataset.connection, 'live');
  api.publishAgents(s4b.body.agents, s4b.body.generation as number);
  assert.match(harness.bannerFor(s4b.body), /Already saved\. Not in effect yet\./u);

  // 2. S5a/S5b (F4): truncated JSON HTTP 200 after disk write -> reads state, retries ONCE, returns 200 Already saved + delivery steps.
  const fp1 = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  assert.notEqual(fp1, fp0);
  actionPosts = 0;
  faultMode = 'truncate_after_write';
  const s5a = await api.saveAgents({
    kind: 'set',
    expect: fp1,
    timeoutMinutes: 30,
    confirmed: true,
  });
  assert.equal(s5a.status, 200, JSON.stringify(s5a));
  assert.equal(s5a.body.changed, false);
  assert.equal(actionPosts, 2);
  api.publishAgents(s5a.body.agents, s5a.body.generation as number);
  assert.match(harness.bannerFor(s5a.body), /Already saved\. Not in effect yet\./u);

  // 3. S4a (F3): Chrome keep-alive replay returns 409 stale_generation after disk write -> reads state, retries ONCE, returns 200 Already saved + delivery steps.
  const fp2 = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  assert.notEqual(fp2, fp1);
  actionPosts = 0;
  faultMode = 'replay_409_after_write';
  const s4a = await api.saveAgents({
    kind: 'set',
    expect: fp2,
    timeoutMinutes: 35,
    confirmed: true,
  });
  assert.equal(s4a.status, 200, JSON.stringify(s4a));
  assert.equal(s4a.body.changed, false);
  assert.equal(actionPosts, 2);
  api.publishAgents(s4a.body.agents, s4a.body.generation as number);
  assert.match(harness.bannerFor(s4a.body), /Already saved\. Not in effect yet\./u);

  // 4. Unreachable service (both action AND /state fail): no second POST, no disconnect, shows Reconnecting…, keeps draft.
  const fp3 = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  harness.editTimeout(40);
  actionPosts = 0;
  faultMode = 'all_down';
  const downRes = await api.saveAgents({
    kind: 'set',
    expect: fp3,
    timeoutMinutes: 40,
    confirmed: true,
  });
  assert.equal(downRes.status, 0);
  assert.equal(actionPosts, 1, 'unreachable /state must not send a second POST');
  assert.equal(api.isConnected(), true, 'single failed action must never disconnect');
  assert.equal(docEl.dataset.connection, 'live');
  assert.match(statusEl.textContent, /Reconnecting…/u);
  assert.equal(harness.getDraft()?.timeoutMinutes, 40);

  // 5. Double dropped action (service /state reachable, both action attempts drop): at most one retry (2 POSTs), never disconnects.
  actionPosts = 0;
  faultMode = 'always_drop_action';
  const doubleDrop = await api.saveAgents({
    kind: 'set',
    expect: fp3,
    timeoutMinutes: 40,
    confirmed: true,
  });
  assert.equal(doubleDrop.status, 0);
  assert.equal(actionPosts, 2, 'must send at most one retry');
  assert.equal(api.isConnected(), true, 'failed retry must not disconnect');
  assert.equal(harness.getDraft()?.timeoutMinutes, 40);

  // 6. F1 (S8): a single 16 s /state stall starts retryUntil AFTER failure -> shows Reconnecting…, does NOT disconnect with 0 retries.
  faultMode = 'none';
  // First clear retryUntil via one healthy poll.
  const healthyPoll = [...activeTimers.values()][0];
  assert.ok(healthyPoll);
  activeTimers.clear();
  await healthyPoll.cb();
  assert.match(statusEl.textContent, /Live\./u);

  faultMode = 'stall_state_16s';
  const stallPoll = [...activeTimers.values()][0];
  assert.ok(stallPoll);
  activeTimers.clear();
  await stallPoll.cb();
  assert.equal(docEl.dataset.connection, 'live', 'single 16s /state stall must not disconnect');
  assert.match(statusEl.textContent, /Reconnecting…/u);
  assert.equal(activeTimers.size, 1, 'must schedule reconnect retry');

  // 7. F2 first half: disconnect cancels scheduled poll timer, and no poll updates #live-status back to "Live." after closed.
  await page.stop();
  // Trigger uncoded 403 disconnect via simulated poll expiry (advance > 15s and fail).
  nowMs += 20_000;
  faultMode = 'all_down';
  const finalPoll = [...activeTimers.values()][0];
  assert.ok(finalPoll);
  activeTimers.clear();
  await finalPoll.cb();
  assert.equal(docEl.dataset.connection, 'closed');
  assert.equal(activeTimers.size, 0, 'disconnect must leave zero active poll timers');
  assert.match(statusEl.textContent, /Live updates stopped/u);
});

test('r2-f1: unexpected error in a live action handler returns JSON 500 with code unavailable and keeps the page connected', async (t) => {
  const project = makeProject(t, verifyOnly);
  const agents = await agentsModel({ repository: project.folder, git }, project.host);
  const initial: PageData = {
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'invented-live-r2-f1', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents,
  };
  let failSave = true;
  const page = await startLivePage(liveShell(), undefined, {
    saveAgents: async () => {
      if (failSave) throw new Error('git_failed: /private/host/path/secret-detail');
      return { status: 200, body: { ok: true, changed: false } };
    },
    refreshModels: async () => {
      throw new Error('unexpected_refresh_boom: /private/host/path');
    },
    applyKey: async () => {
      throw new Error('unexpected_key_boom: sk-never-leak-this');
    },
  });
  t.after(() => page.stop());
  page.publish(initial);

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
  const stateRes = await fetch(origin + '/state', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ since: 0 }),
  });
  assert.equal(stateRes.status, 200);
  const { generation } = (await stateRes.json()) as { generation: number };

  for (const endpoint of ['/action/agents', '/action/models-refresh', '/action/keys']) {
    const res = await fetch(origin + endpoint, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ generation, payload: {} }),
    });
    assert.equal(res.status, 500, `${endpoint} must return 500 JSON, not bare 403`);
    const raw = await res.text();
    assert.doesNotMatch(raw, /\/private\/host\/path|sk-never-leak-this|git_failed/u);
    const body = JSON.parse(raw) as {
      ok: boolean;
      code: string;
      message: string;
      generation: number;
    };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'unavailable');
    assert.equal(body.generation, generation);
    assert.ok(body.message.length > 0);
  }

  // Service and authenticated session stay alive after handler throws.
  failSave = false;
  const afterState = await fetch(origin + '/state', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ since: generation }),
  });
  assert.equal(afterState.status, 200);
  const followUp = await fetch(origin + '/action/agents', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ generation, payload: {} }),
  });
  assert.equal(followUp.status, 200);
  const followBody = (await followUp.json()) as { ok: boolean };
  assert.equal(followBody.ok, true);

  // Verify live.js keeps the page connected on that HTTP 500 JSON response (never disconnects).
  failSave = true;
  const page2 = await startLivePage(liveShell(), undefined, {
    saveAgents: async () => {
      if (failSave) throw new Error('unexpected_save_crash');
      return { status: 200, body: { ok: true, changed: false } };
    },
  });
  t.after(() => page2.stop());
  page2.publish(initial);
  const liveUrl = new URL(page2.address);
  const statusEl = { textContent: '' };
  const docEl = { dataset: {} as Record<string, string> };
  const timers = new Map<number, () => Promise<void> | void>();
  let nextTimer = 1;
  type LiveApi = {
    saveAgents: (payload: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
    isConnected: () => boolean;
  };
  let liveApiRef: LiveApi | null = null;
  const liveJs = readFileSync(new URL('../src/ui/page/live.js', import.meta.url), 'utf8');
  await runInNewContext(
    `(async () => {
      ${liveJs};
      await connectPage((_data, liveApi) => {
        onConnected(liveApi);
        return () => {};
      }, 'temrax ui');
    })()`,
    {
      location: { protocol: 'http:', hash: liveUrl.hash, origin: liveUrl.origin },
      history: { replaceState() {} },
      document: {
        documentElement: docEl,
        hidden: false,
        getElementById(id: string) {
          return id === 'live-status' ? statusEl : null;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
      },
      sessionStorage: {
        store: new Map<string, string>(),
        getItem(k: string) {
          return this.store.get(k) ?? null;
        },
        setItem(k: string, v: string) {
          this.store.set(k, v);
        },
        removeItem(k: string) {
          this.store.delete(k);
        },
      },
      addEventListener() {},
      onConnected(api: LiveApi) {
        liveApiRef = api;
      },
      fetch: (input: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set('origin', liveUrl.origin);
        return fetch(input.startsWith('/') ? liveUrl.origin + input : input, {
          ...init,
          headers,
        });
      },
      AbortSignal,
      performance,
      setTimeout(fn: () => Promise<void> | void) {
        const id = nextTimer++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout(id: number) {
        timers.delete(id);
      },
    },
  );
  assert.equal(docEl.dataset.connection, 'live');
  assert.ok(liveApiRef);
  const api = liveApiRef as LiveApi;
  const liveErr = await api.saveAgents({});
  assert.equal(liveErr.status, 500);
  assert.equal(liveErr.body.code, 'unavailable');
  assert.equal(api.isConnected(), true, 'HTTP 500 JSON must keep live page connected');
  assert.equal(docEl.dataset.connection, 'live');
  assert.doesNotMatch(statusEl.textContent, /Live updates stopped/u);

  failSave = false;
  const liveOk = await api.saveAgents({});
  assert.equal(liveOk.status, 200);
  assert.equal(liveOk.body.ok, true);
});

test('r2-f2: feature-branch delivery steps omit gh pr create when pushed and mention updating an open PR when unpushed', async (t) => {
  const baseApplied = (next: Applied['next']): Applied => ({
    changes: [],
    notices: [],
    matrix: {
      schemaVersion: 10,
      gate: 'required',
      setup: 'verify',
      matrix: [],
      agents: [],
      pairings: [],
      shares: [],
      limits: { maxBudgetUsd: 0, budgetPolicy: 'stop', timeoutMs: 0 },
      hints: [],
    },
    fingerprint: 'fp1234',
    main: 'origin/main',
    inEffect: false,
    next,
  });

  // 1. Pushed feature branch: gh pr create is omitted completely.
  const pushedSteps = deliverySteps(
    baseApplied({
      kind: 'pr',
      branch: 'feat/settings',
      isReviewed: false,
      needsQa: false,
      knowsCriteria: true,
      github: true,
      committed: true,
      pushed: true,
      onBranch: true,
    }),
  );
  const pushedCmds = pushedSteps.filter((s) => s.kind === 'command').map((s) => s.text);
  const pushedAll = pushedSteps.map((s) => s.text).join('\n');
  assert.equal(
    pushedCmds.some((c) => c.includes('gh pr create')),
    false,
    pushedAll,
  );
  assert.doesNotMatch(pushedAll, /gh pr create/u);
  assert.deepEqual(pushedCmds, ['temrax deliver']);

  // 2. Unpushed feature branch (GitHub): no bare command `gh pr create --fill`, prose mentions updating open PR.
  const unpushedGh = deliverySteps(
    baseApplied({
      kind: 'pr',
      branch: 'feat/settings',
      isReviewed: false,
      needsQa: false,
      knowsCriteria: true,
      github: true,
      committed: false,
      pushed: false,
      onBranch: true,
    }),
  );
  const unpushedGhCmds = unpushedGh.filter((s) => s.kind === 'command').map((s) => s.text);
  const unpushedGhProse = unpushedGh
    .filter((s) => s.kind === 'text')
    .map((s) => s.text)
    .join('\n');
  assert.equal(unpushedGhCmds.includes('gh pr create --fill'), false, unpushedGhCmds.join('\n'));
  assert.match(unpushedGhProse, /or update the open pull request/u);
  assert.ok(unpushedGhCmds.includes('temrax deliver'));

  // 3. Unpushed feature branch (non-GitHub): prose mentions updating open PR.
  const unpushedOther = deliverySteps(
    baseApplied({
      kind: 'pr',
      branch: 'feat/settings',
      isReviewed: false,
      needsQa: false,
      knowsCriteria: true,
      github: false,
      committed: true,
      pushed: false,
      onBranch: true,
    }),
  );
  assert.match(
    unpushedOther
      .filter((s) => s.kind === 'text')
      .map((s) => s.text)
      .join('\n'),
    /or update the open pull request/u,
  );

  // 4. Counterpart — fresh branch from main (`onBranch: false`): still emits command `gh pr create --fill`.
  const freshBranch = deliverySteps(
    baseApplied({
      kind: 'pr',
      branch: 'temrax-agents',
      isReviewed: false,
      needsQa: false,
      knowsCriteria: true,
      github: true,
      committed: false,
      pushed: false,
      onBranch: false,
    }),
  );
  assert.ok(
    freshBranch.some((s) => s.kind === 'command' && s.text === 'gh pr create --fill'),
    JSON.stringify(freshBranch),
  );

  // 5. Real Git feature branch via agentsModel: pushed omits gh pr create; committed-unpushed says "or update the open pull request".
  const project = makeProject(t, verifyOnly);
  const runGit = (...args: string[]) =>
    execFileSync(git, args, {
      cwd: project.folder,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
  runGit('branch', '-M', 'main');
  const mainHead = runGit('rev-parse', 'HEAD').trim();
  runGit('remote', 'set-url', 'origin', 'https://github.com/example/repo.git');
  runGit('update-ref', 'refs/remotes/origin/main', mainHead);
  runGit('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  runGit('switch', '-c', 'feat/work-pr');
  const setRes = await project.run(
    'agents',
    'set',
    '--timeout',
    '25',
    '--repository',
    project.folder,
  );
  assert.equal(setRes.exit, 0, setRes.text);
  runGit('add', 'temrax.config.json');
  runGit('commit', '-m', 'Update timeout on feature branch');

  const unpushedModel = await agentsModel({ repository: project.folder, git }, project.host);
  const unpushedReal = unpushedModel.workingDelivery ?? [];
  assert.equal(
    unpushedReal.some((s) => s.kind === 'command' && s.text === 'gh pr create --fill'),
    false,
    JSON.stringify(unpushedReal),
  );
  assert.match(unpushedReal.map((s) => s.text).join('\n'), /or update the open pull request/u);

  // Simulate pushed state by pointing refs/remotes/origin/feat/work-pr to HEAD.
  const head = runGit('rev-parse', 'HEAD').trim();
  runGit('update-ref', 'refs/remotes/origin/feat/work-pr', head);
  const pushedModel = await agentsModel({ repository: project.folder, git }, project.host);
  const pushedReal = pushedModel.workingDelivery ?? [];
  assert.equal(
    pushedReal.some((s) => s.text.includes('gh pr create')),
    false,
    JSON.stringify(pushedReal),
  );
  assert.ok(pushedReal.some((s) => s.kind === 'command' && s.text === 'temrax deliver'));
});
