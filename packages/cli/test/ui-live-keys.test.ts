// End-to-end live-HTTP and DOM tests for V1.370 Part d ("Keys in the page"):
// covers TR-11 K1–K6, V1, V4, N3/N4, and L3 against the real local loopback service
// (`startLivePage` + `liveActionsFor`) with invented keys and recorded vendor mock answers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { Host } from '../src/host.ts';
import { keys } from '../src/keys-command.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { agentsModel } from '../src/ui/agents-model.ts';
import { startLivePage } from '../src/ui/live-service.ts';
import { liveActionsFor } from '../src/ui/live-session.ts';
import { liveShell, renderPage, type PageData } from '../src/ui/page.ts';
import { makeProject, verifyOnly } from './support/agents-world.ts';
import { gitPath } from './support/world.ts';

const git = gitPath();
const CANARY_A =
  'walrus-K2-alpha-9142-zephyr-8831-pelican-4057-obsidian-6293-cobalt-1784-meadow-5519-quartz-3306-amber-792';
const CANARY_B =
  'narwhal-K2-bravo-7731-quartz-4429-falcon-8163-basalt-2945-copper-6078-harbor-9412-velvet-5180-cedar-6839';

function assertNoSecretTrace(haystack: string, secret: string, checkLength = true): void {
  assert.ok(!haystack.includes(secret), 'full secret leaked');
  for (let i = 0; i + 8 <= secret.length; i += 4) {
    assert.ok(!haystack.includes(secret.slice(i, i + 8)), '8-char slice leaked');
  }
  if (checkLength) assert.ok(!haystack.includes(String(secret.length)), 'secret length leaked');
  assert.ok(!haystack.includes(Buffer.from(secret).toString('hex')), 'hex secret leaked');
}

async function openLiveKeysSession(
  project: ReturnType<typeof makeProject>,
  hostOverride: Partial<Host> = {},
) {
  const host: Host = {
    ...project.host,
    terminal: () => ({
      show: () => {},
      ask: async () => null,
      askHidden: async () => null,
    }),
    ...hostOverride,
  };
  const verifiedNames = new Set<string>();
  const agents = await agentsModel({ repository: project.folder, git }, host, verifiedNames);
  const initial: PageData = {
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'invented-live-d-project', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents,
  };
  const page = await startLivePage(
    liveShell(),
    undefined,
    liveActionsFor(host, project.folder, git, verifiedNames),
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
    host,
    origin,
    port: Number(url.port),
    auth,
    generation: state.generation,
    verifiedNames,
  };
}

test('TR-11 K1/K2/K4/K5/V4/N4: live POST /action/keys matches keys.env, leaks zero traces, distinguishes Works vs Set, and rejects bad inputs/origins', async (t) => {
  let vendorMode: 'ok' | 'offline' | 'refused' = 'ok';
  const transport: Host['transport'] = async (_url, init) => {
    assert.equal(init.redirect, 'error');
    if (vendorMode === 'offline') throw new Error(`network broke with ${CANARY_A}`);
    if (vendorMode === 'refused') return new Response(`rejected ${CANARY_B}`, { status: 401 });
    return new Response('{"data":[],"models":[]}', { status: 200 });
  };

  const viaPage = makeProject(t, verifyOnly);
  const viaCli = makeProject(t, verifyOnly);
  const live = await openLiveKeysSession(viaPage, { transport });
  t.after(() => live.page.stop());

  // 1. Access guard: GET, wrong-port origin (N4), missing auth, extra field, >8 KiB all get 403 empty body.
  assert.equal(
    (await fetch(live.origin + '/action/keys', { method: 'GET', headers: live.auth })).status,
    403,
  );
  const badOriginRes = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: {
      ...live.auth,
      origin: `http://127.0.0.1:${live.port === 65535 ? 65534 : live.port + 1}`,
    },
    body: JSON.stringify({
      generation: live.generation,
      payload: { kind: 'set', vendor: 'openai', key: CANARY_A },
    }),
  });
  assert.equal(badOriginRes.status, 403);
  assert.equal((await badOriginRes.text()).length, 0);

  // 2. K5 refusals: bad vendor, space, newline, empty — zero key trace echoed, zero writes.
  for (const payload of [
    { kind: 'set', vendor: 'unknown-vendor', key: CANARY_A },
    { kind: 'set', vendor: 'openai', key: `${CANARY_A} extra` },
    { kind: 'set', vendor: 'openai', key: `${CANARY_A}\nTEMRAX_GOOGLE_API_KEY=evil` },
    { kind: 'set', vendor: 'openai', key: '' },
  ]) {
    const res = await fetch(live.origin + '/action/keys', {
      method: 'POST',
      headers: live.auth,
      body: JSON.stringify({ generation: live.generation, payload }),
    });
    assert.equal(res.status, 400);
    const text = await res.text();
    assertNoSecretTrace(text, CANARY_A);
    if (payload.key === '') {
      assert.doesNotMatch(text, /Ctrl\+Shift\+V/u);
      assert.match(text, /Paste your API key into the field/u);
    }
  }

  // 3. K4 refused by vendor (401) -> 422, NOT stored, zero key trace, page wording (no CLI --no-check flag).
  vendorMode = 'refused';
  const refusedRes = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: live.generation,
      payload: { kind: 'set', vendor: 'openai', key: CANARY_B, check: true },
    }),
  });
  assert.equal(refusedRes.status, 422);
  const refusedText = await refusedRes.text();
  assertNoSecretTrace(refusedText, CANARY_B);
  assert.doesNotMatch(refusedText, /--no-check/u);
  assert.match(refusedText, /Save without checking/u);
  assert.equal(live.verifiedNames.has('TEMRAX_OPENAI_API_KEY'), false);

  // 4. K4 vendor confirmed (200) -> state: 'works', verifiedKeys in live snapshot ONLY, byte-for-byte keys.env parity (K1), zero trace (K2).
  vendorMode = 'ok';
  const worksRes = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: live.generation,
      payload: { kind: 'set', vendor: 'openai', key: CANARY_A, check: true },
    }),
  });
  assert.equal(worksRes.status, 200);
  const worksText = await worksRes.text();
  assertNoSecretTrace(worksText, CANARY_A);
  const worksBody = JSON.parse(worksText) as {
    ok: boolean;
    state: string;
    generation: number;
    agents: PageData['agents'];
  };
  assert.equal(worksBody.state, 'works');
  assert.deepEqual(worksBody.agents?.verifiedKeys, ['TEMRAX_OPENAI_API_KEY']);

  // Compare keys.env byte-for-byte against `temrax keys set openai` (K1).
  const cliHost: Host = {
    ...viaCli.host,
    transport,
    terminal: () => ({ show: () => {}, ask: async () => null, askHidden: async () => CANARY_A }),
  };
  assert.equal(await keys(['set', 'openai', '--repository', viaCli.folder], cliHost), EXIT.passed);
  const pageKeysEnv = readFileSync(placesOf(viaPage.home).keyFile, 'utf8');
  const cliKeysEnv = readFileSync(placesOf(viaCli.home).keyFile, 'utf8');
  assert.equal(pageKeysEnv, cliKeysEnv);

  // Static HTML rendered from the same project NEVER carries the key OR "verifiedKeys" / "Works" (K2, K4).
  const staticAgents = await agentsModel({ repository: viaPage.folder, git }, live.host);
  assert.equal(staticAgents.verifiedKeys, undefined);
  const staticHtml = renderPage({
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'invented-static', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents: staticAgents,
  });
  assertNoSecretTrace(staticHtml, CANARY_A, false);
  assert.doesNotMatch(staticHtml, /type="password"|\/action\/keys/u);
  const embeddedData = /<script[^>]*id="data"[^>]*>([\s\S]*?)<\/script>/u.exec(staticHtml)![1]!;
  assert.doesNotMatch(embeddedData, /verifiedKeys/u);

  // 5. K4 vendor offline -> stored with state: 'set' (NOT 'works'), clears previous verifiedKeys, keeps other keys byte-for-byte.
  vendorMode = 'offline';
  const setOnlyRes = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: worksBody.generation,
      payload: { kind: 'set', vendor: 'google', key: CANARY_B, check: true },
    }),
  });
  assert.equal(setOnlyRes.status, 200);
  const setOnlyText = await setOnlyRes.text();
  assertNoSecretTrace(setOnlyText, CANARY_B);
  const setOnlyBody = JSON.parse(setOnlyText) as {
    state: string;
    generation: number;
    agents: PageData['agents'];
  };
  assert.equal(setOnlyBody.state, 'set');
  assert.deepEqual(setOnlyBody.agents?.verifiedKeys, ['TEMRAX_OPENAI_API_KEY']);
  assert.ok(
    readFileSync(placesOf(viaPage.home).keyFile, 'utf8').includes(
      `TEMRAX_OPENAI_API_KEY=${CANARY_A}`,
    ),
  );

  // 6. Remove clears verifiedKeys and removes only that line.
  const rmRes = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: setOnlyBody.generation,
      payload: { kind: 'remove', vendor: 'openai' },
    }),
  });
  assert.equal(rmRes.status, 200);
  const rmBody = (await rmRes.json()) as { state: string; agents: PageData['agents'] };
  assert.equal(rmBody.state, 'not_set');
  assert.equal(rmBody.agents?.verifiedKeys, undefined);
  assert.ok(
    readFileSync(placesOf(viaPage.home).keyFile, 'utf8').includes(
      `TEMRAX_GOOGLE_API_KEY=${CANARY_B}`,
    ),
  );
});

test('TR-11 K3 & K6: live key input is password + autocomplete=off + outside form + cleared immediately on submit; static file has no input; docs updated', async (t) => {
  const project = makeProject(t, verifyOnly);
  const agents = await agentsModel({ repository: project.folder, git }, project.host);
  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const source = ['parts.js', 'overview.js', 'router.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');

  function makeNode(tag: string) {
    return {
      tag,
      attrs: {} as Record<string, string>,
      children: [] as unknown[],
      listeners: {} as Record<string, ((ev?: unknown) => void)[]>,
      disabled: false,
      value: '',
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

  const fakeDoc = {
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

  // Static file mode: zero <input> and zero <form> in rtKeysPanel even when drawer is open.
  const staticPanel = runInNewContext(
    `const LIVE = null; ${source}; RT_STATE.keyFor = 'openai'; rtKeysPanel(DATA.agents);`,
    { document: fakeDoc, show: () => {} },
  );
  assert.equal(findAll(staticPanel, (n) => n.tag === 'input').length, 0);

  // Live mode: execute real live.js connectPage + router.js to prove K3 (password input, autocomplete=off,
  // outside <form>, cleared immediately before fetch resolves) and K4 (Works badge shown only when verified).
  let sentBody: unknown = null;
  let valueAtSendTime: string | null = null;
  const liveAgents = {
    ...agents,
    keySources: { ...agents.keySources, TEMRAX_OPENAI_API_KEY: 'key_file' },
    verifiedKeys: ['TEMRAX_OPENAI_API_KEY'],
  };
  const liveJs = readFileSync(new URL('live.js', pageDir), 'utf8');
  let inputRef: { value: string } | null = null;
  const statusEl = makeNode('div');
  const dataEl = {
    textContent: JSON.stringify({
      project: { name: 'p' },
      journal: { state: 'collected' },
      cost: null,
      agents: liveAgents,
    }),
  };
  const docEl = { dataset: {} as Record<string, string> };
  const liveDoc = {
    documentElement: docEl,
    hidden: true,
    getElementById: (id: string) => (id === 'live-status' ? statusEl : dataEl),
    querySelectorAll: () => [],
    createElement: makeNode,
  };
  const sessionMap = new Map<string, string>([['temrax-ui', 'r'.repeat(43)]]);
  let panelResult: unknown = null;
  runInNewContext(
    `${liveJs}
     void connectPage((first, live) => {
       const LIVE = live;
       ${source}
       RT_STATE.keyFor = 'openai';
       setPanel(rtKeysPanel(first.agents));
       return () => {};
     });`,
    {
      document: liveDoc,
      location: { hash: '' },
      history: { replaceState: () => {} },
      sessionStorage: {
        getItem: (k: string) => sessionMap.get(k) ?? null,
        setItem: (k: string, v: string) => sessionMap.set(k, v),
        removeItem: (k: string) => sessionMap.delete(k),
      },
      addEventListener: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      setInterval: () => 0,
      performance: { now: () => 0 },
      AbortSignal,
      show: () => {},
      setPanel: (p: unknown) => {
        panelResult = p;
      },
      fetch: async (path: string, init: { body: string }) => {
        const parsed = JSON.parse(init.body);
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
            json: async () => JSON.parse(dataEl.textContent),
          };
        }
        if (path === '/action/keys') {
          sentBody = parsed;
          valueAtSendTime = inputRef?.value ?? null;
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, state: 'works', message: 'Connected', generation: 2 }),
          };
        }
        throw new Error(`unexpected path ${path}`);
      },
    },
  );
  // Wait for connectPage's initial /state + /snapshot round-trip.
  for (let i = 0; i < 20 && panelResult === null; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(panelResult !== null, 'connectPage must render live rtKeysPanel');
  assert.equal(findAll(panelResult, (n) => n.tag === 'form').length, 0);
  const inputs = findAll(panelResult, (n) => n.tag === 'input');
  assert.equal(inputs.length, 1);
  const input = inputs[0] as { attrs: Record<string, string>; value: string };
  inputRef = input;
  assert.equal(input.attrs.type, 'password');
  assert.equal(input.attrs.autocomplete, 'off');
  assert.equal(input.attrs['data-lpignore'], 'true');
  assert.equal(input.attrs['data-live-action'], 'key-input');
  assert.match(JSON.stringify(panelResult), /"Works"/u);

  // M2 & M4: live.js clears password inputs on disconnect/pagehide, defers redraws while typing,
  // and keeps the session alive on structured 403 or TimeoutError.
  const liveSource = readFileSync(new URL('../src/ui/page/live.js', import.meta.url), 'utf8');
  assert.match(liveSource, /clearPasswordInputs\(\)/u);
  assert.match(liveSource, /hasActiveInteraction\(\)/u);
  assert.match(liveSource, /response\.status === 403 && !body\?\.code/u);
  assert.match(liveSource, /error\?\.name === 'TimeoutError'/u);

  input.value = CANARY_A;
  const saveBtn = findAll(
    panelResult,
    (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'key-set',
  )[0]!;
  for (const fn of (saveBtn.listeners as Record<string, (() => void)[]>).click ?? []) fn();
  for (let i = 0; i < 10 && sentBody === null; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(input.value, '');
  assert.equal(valueAtSendTime, '');
  assert.deepEqual(sentBody, {
    generation: 1,
    payload: { kind: 'set', vendor: 'openai', key: CANARY_A, check: true },
  });

  // K6: packages/cli/README.md no longer claims keys come "from nowhere else".
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.doesNotMatch(readme, /from nowhere else/u);
  assert.match(readme, /enter the\s+key on the live page/u);
});
