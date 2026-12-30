// End-to-end live-HTTP and page-wiring tests for live configuration saves against the real local
// loopback service (`startLivePage` + `liveActionsFor`) on disposable projects. Zero live vendor calls.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { fingerprintOf } from '../src/agents/read.ts';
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
  assert.deepEqual(order, ['onSaved', 'publishAgents']);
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
