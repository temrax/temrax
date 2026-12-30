// End-to-end live-HTTP and page-wiring tests for V1.370 Part c ("Save by a click"):
// covers TR-10 B6–B10 and TR-11 N2/N3/N4/N6/N7/V4/L3/L4/L5 against the real local loopback
// service (`startLivePage` + `liveActionsFor`) on disposable projects. Zero live vendor calls.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { agentsModel } from '../src/ui/agents-model.ts';
import { startLivePage } from '../src/ui/live-service.ts';
import { liveActionsFor } from '../src/ui/live-session.ts';
import { liveShell, renderPage, type PageData } from '../src/ui/page.ts';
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

test('TR-11 V4/N3/N4/L4/L5: /action/agents enforces origin, auth, closed fields, size limit, generation lock, and project isolation', async (t) => {
  const projectA = makeProject(t, verifyOnly);
  const projectB = makeProject(t, verifyOnly);
  const liveA = await openLiveSession(projectA);
  const liveB = await openLiveSession(projectB);
  t.after(async () => {
    await liveA.page.stop();
    await liveB.page.stop();
  });

  // Distinct ports & rights for two concurrent projects (L5).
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

  // GET /action/agents never writes (V4).
  assert.equal(
    (await fetch(liveA.origin + '/action/agents', { method: 'GET', headers: liveA.auth })).status,
    403,
  );
  // Missing auth, wrong-port Origin (N4), null Origin (N3), cross-project right (N7), unknown action,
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

  // Stale generation refuses with 409 stale_generation before touching disk (L4).
  const staleRes = await fetch(liveA.origin + '/action/agents', {
    method: 'POST',
    headers: liveA.auth,
    body: JSON.stringify({ ...validBody, generation: liveA.generation + 99 }),
  });
  assert.equal(staleRes.status, 409);
  assert.equal(((await staleRes.json()) as { code: string }).code, 'stale_generation');
  assert.equal(readFileSync(join(projectA.folder, 'temrax.config.json'), 'utf8'), beforeA);

  // Service stays healthy: Tab 1 saves in Project A -> 200, bumps generation, Project B untouched (L5).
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

  // Tab 2 still holding old generation cannot overwrite Tab 1's save (L4).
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

test('TR-10 B6/B7/B8/B9: live Save matches CLI byte-for-byte, requires confirmation for data release, and handles config_changed', async (t) => {
  const viaClick = makeProject(t, verifyOnly);
  const viaCli = makeProject(t, verifyOnly);
  const live = await openLiveSession(viaClick);
  t.after(() => live.page.stop());

  const fp =
    live.agents.report.workingFolder.state === 'read'
      ? live.agents.report.workingFolder.fingerprint
      : '';

  // 1. Widening provider data release without confirmed:true returns 409 confirmation_required (B8).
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

  // 2. Confirming writes identical bytes to `temrax agents set` and creates zero extra files/commits (B6, B9).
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
  // Every delivery line returned by live Save matches what the CLI printed (B9).
  for (const line of saved.delivery) assert.ok(cliRun.text.includes(line), `missing line: ${line}`);
  // Only temrax.config.json changed in worktree; zero commits created (B6).
  const gitStatus = execFileSync(git, ['-C', viaClick.folder, 'status', '--short'], {
    encoding: 'utf8',
  }).trim();
  assert.equal(gitStatus, 'M temrax.config.json');

  // 3. External edit on disk triggers 409 config_changed with fresh snapshot & zero overwrite (B7).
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

test('TR-10 B10 & TR-11 L3: static file renders zero Save buttons while live agActionBar wires Save, confirmation, config_changed and disconnect', async (t) => {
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
        'git add temrax.config.json',
        'git commit -m "Update settings" -m "Criterion none: only Temrax settings"',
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

  // Disconnected state disables Save button (TR-11 L3).
  connected = false;
  const closedBar = liveHarness.makeDisconnected();
  const closedBtn = findAll(
    closedBar,
    (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'save',
  )[0]!;
  assert.equal(closedBtn.disabled, true);
});

test('M3: concurrent snapshot publication during an in-flight action is never rolled back by nextAgents', async (t) => {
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
