// End-to-end live-HTTP and DOM tests for personal API key management on the live UI page
// against the real local loopback service (`startLivePage` + `liveActionsFor`) with invented keys
// and recorded vendor mock answers.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { fingerprintOf } from '../src/agents/read.ts';
import type { Host } from '../src/host.ts';
import { keys } from '../src/keys-command.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { agentsModel } from '../src/ui/agents-model.ts';
import { startLivePage } from '../src/ui/live-service.ts';
import { liveActionsFor } from '../src/ui/live-session.ts';
import { liveShell, renderPage, type PageData } from '../src/ui/page.ts';
import { createVerifiedKeyStore } from '../src/ui/verified-keys.ts';
import { makeProject, verifyOnly } from './support/agents-world.ts';
import { gitPath } from './support/world.ts';

const git = gitPath();
const CANARY_A =
  'walrus-canary-alpha-9142-zephyr-8831-pelican-4057-obsidian-6293-cobalt-1784-meadow-5519-quartz-3306-amber-792';
const CANARY_B =
  'narwhal-canary-bravo-7731-quartz-4429-falcon-8163-basalt-2945-copper-6078-harbor-9412-velvet-5180-cedar-6839';

function humanSentencesOf(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const sentences: string[] = [];
    const walk = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
        return;
      }
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (
          typeof entry === 'string' &&
          (key === 'message' ||
            key === 'problem' ||
            key === 'stopped' ||
            key === 'cause' ||
            key === 'next')
        ) {
          sentences.push(entry);
        } else if (entry && typeof entry === 'object') {
          walk(entry);
        }
      }
    };
    walk(parsed);
    return sentences;
  } catch {
    return [];
  }
}

function assertNoSecretTrace(haystack: string, secret: string, checkLength = true): void {
  assert.ok(!haystack.includes(secret), 'full secret leaked');
  for (let i = 0; i + 8 <= secret.length; i += 4) {
    assert.ok(!haystack.includes(secret.slice(i, i + 8)), '8-char slice leaked');
  }
  if (checkLength) {
    const lengthText = String(secret.length);
    for (const sentence of humanSentencesOf(haystack)) {
      assert.ok(!sentence.includes(lengthText), 'secret length leaked');
    }
  }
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
  const verifiedKeys = createVerifiedKeyStore();
  const agents = await agentsModel({ repository: project.folder, git }, host, verifiedKeys);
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
    liveActionsFor(host, project.folder, git, verifiedKeys),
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
    verifiedKeys,
  };
}

test('live POST /action/keys matches keys.env, leaks zero traces, distinguishes Works vs Set, and rejects bad inputs/origins', async (t) => {
  let vendorMode: 'ok' | 'offline' | 'refused' = 'ok';
  const transport: Host['transport'] = async (_url, init) => {
    assert.equal(init.redirect, 'error');
    if (vendorMode === 'offline') throw new Error(`network broke with ${CANARY_A}`);
    if (vendorMode === 'refused') return new Response(`rejected ${CANARY_B}`, { status: 401 });
    return new Response('{"data":[],"has_more":false,"models":[]}', { status: 200 });
  };

  const viaPage = makeProject(t, verifyOnly);
  const viaCli = makeProject(t, verifyOnly);
  const live = await openLiveKeysSession(viaPage, { transport });
  t.after(() => live.page.stop());

  // 1. Access guard: GET, wrong-port origin, missing auth, extra field, >8 KiB all get 403 empty body.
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
      payload: {
        kind: 'set',
        vendor: 'openai',
        expectedName: 'TEMRAX_OPENAI_API_KEY',
        key: CANARY_A,
      },
    }),
  });
  assert.equal(badOriginRes.status, 403);
  assert.equal((await badOriginRes.text()).length, 0);

  // 2. Input refusals: bad vendor, space, newline, empty — zero key trace echoed, zero writes.
  for (const payload of [
    { kind: 'set', vendor: 'unknown-vendor', expectedName: 'TEMRAX_OPENAI_API_KEY', key: CANARY_A },
    {
      kind: 'set',
      vendor: 'openai',
      expectedName: 'TEMRAX_OPENAI_API_KEY',
      key: `${CANARY_A} extra`,
    },
    {
      kind: 'set',
      vendor: 'openai',
      expectedName: 'TEMRAX_OPENAI_API_KEY',
      key: `${CANARY_A}\nTEMRAX_GOOGLE_API_KEY=evil`,
    },
    { kind: 'set', vendor: 'openai', expectedName: 'TEMRAX_OPENAI_API_KEY', key: '' },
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

  // 3. Refused by vendor (401) -> 422, NOT stored, zero key trace, page wording (no CLI --no-check flag).
  vendorMode = 'refused';
  const refusedRes = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: live.generation,
      payload: {
        kind: 'set',
        vendor: 'openai',
        expectedName: 'TEMRAX_OPENAI_API_KEY',
        key: CANARY_B,
        check: true,
      },
    }),
  });
  assert.equal(refusedRes.status, 422);
  const refusedText = await refusedRes.text();
  assertNoSecretTrace(refusedText, CANARY_B);
  assert.doesNotMatch(refusedText, /--no-check/u);
  assert.match(refusedText, /Save without checking/u);
  assert.deepEqual(
    live.verifiedKeys.currentMatches(live.host, [
      { vendor: 'openai', name: 'TEMRAX_OPENAI_API_KEY' },
    ]),
    [],
  );

  // 4. Vendor confirmed (200) -> state: 'works', verifiedKeys in live snapshot ONLY, byte-for-byte keys.env parity, zero trace.
  vendorMode = 'ok';
  const worksRes = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: live.generation,
      payload: {
        kind: 'set',
        vendor: 'openai',
        expectedName: 'TEMRAX_OPENAI_API_KEY',
        key: CANARY_A,
        check: true,
      },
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

  // Compare keys.env byte-for-byte against `temrax keys set openai`.
  const cliHost: Host = {
    ...viaCli.host,
    transport,
    terminal: () => ({ show: () => {}, ask: async () => null, askHidden: async () => CANARY_A }),
  };
  assert.equal(await keys(['set', 'openai', '--repository', viaCli.folder], cliHost), EXIT.passed);
  const pageKeysEnv = readFileSync(placesOf(viaPage.home).keyFile, 'utf8');
  const cliKeysEnv = readFileSync(placesOf(viaCli.home).keyFile, 'utf8');
  assert.equal(pageKeysEnv, cliKeysEnv);

  // Static HTML rendered from the same project NEVER carries the key OR "verifiedKeys" / "Works".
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

  // 5. Vendor offline -> stored with state: 'set' (NOT 'works'), clears previous verifiedKeys, keeps other keys byte-for-byte.
  vendorMode = 'offline';
  const setOnlyRes = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: worksBody.generation,
      payload: {
        kind: 'set',
        vendor: 'google',
        expectedName: 'TEMRAX_GOOGLE_API_KEY',
        key: CANARY_B,
        check: true,
      },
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

  // 6. Externally replacing key A with unchecked key B in keys.env drops "Works" immediately.
  const keyFilePath = placesOf(viaPage.home).keyFile;
  writeFileSync(
    keyFilePath,
    `TEMRAX_OPENAI_API_KEY=${CANARY_B}\nTEMRAX_GOOGLE_API_KEY=${CANARY_B}\n`,
    'latin1',
  );
  const afterExternalReplace = await agentsModel(
    { repository: viaPage.folder, git },
    live.host,
    live.verifiedKeys,
  );
  assert.equal(afterExternalReplace.verifiedKeys, undefined);
  // Restore CANARY_A -> verified match returns without ever writing secrets or hashes to disk.
  writeFileSync(
    keyFilePath,
    `TEMRAX_OPENAI_API_KEY=${CANARY_A}\nTEMRAX_GOOGLE_API_KEY=${CANARY_B}\n`,
    'latin1',
  );
  const afterRestore = await agentsModel(
    { repository: viaPage.folder, git },
    live.host,
    live.verifiedKeys,
  );
  assert.deepEqual(afterRestore.verifiedKeys, ['TEMRAX_OPENAI_API_KEY']);

  // 7. Remove clears verifiedKeys and removes only that line.
  const rmRes = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: setOnlyBody.generation,
      payload: { kind: 'remove', vendor: 'openai', expectedName: 'TEMRAX_OPENAI_API_KEY' },
    }),
  });
  assert.equal(rmRes.status, 200);
  const rmBody = (await rmRes.json()) as { state: string; agents: PageData['agents'] };
  assert.equal(rmBody.state, 'not_set');
  assert.equal(rmBody.agents?.verifiedKeys, undefined);
  assert.ok(readFileSync(keyFilePath, 'utf8').includes(`TEMRAX_GOOGLE_API_KEY=${CANARY_B}`));
});

test('POST /action/keys returns 409 key_name_changed with refreshed agents when credentials.names changes on disk', async (t) => {
  const project = makeProject(t, verifyOnly);
  const live = await openLiveKeysSession(project, {
    transport: async () =>
      new Response('{"data":[],"has_more":false,"models":[]}', { status: 200 }),
  });
  t.after(() => live.page.stop());

  // Change openai's credential entry name in temrax.config.json after the session opened.
  const cfgPath = join(project.folder, 'temrax.config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.credentials = { names: [{ provider: 'openai', name: 'TEMRAX_RENAMED_OPENAI_KEY' }] };
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

  const res = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: live.generation,
      payload: {
        kind: 'set',
        vendor: 'openai',
        expectedName: 'TEMRAX_OPENAI_API_KEY',
        key: CANARY_A,
        check: true,
      },
    }),
  });
  assert.equal(res.status, 409);
  const text = await res.text();
  assertNoSecretTrace(text, CANARY_A);
  const body = JSON.parse(text) as {
    ok: boolean;
    code: string;
    generation: number;
    agents: PageData['agents'];
  };
  assert.equal(body.ok, false);
  assert.equal(body.code, 'key_name_changed');
  assert.equal(body.generation, live.generation + 1);
  assert.equal(body.agents?.workingConfig?.credentialNames?.openai, 'TEMRAX_RENAMED_OPENAI_KEY');
});

test('live key input passes expectedName, renders "Set, not checked yet" when unverified, and preserves refusal across in-flight and queued redraws', async (t) => {
  const project = makeProject(t, verifyOnly);
  const agents = await agentsModel({ repository: project.folder, git }, project.host);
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
  assert.match(JSON.stringify(staticPanel), /never enters this page/u);

  // Live mode: execute real live.js connectPage + router.js to verify password input clearing,
  // expectedName forwarding, "Works" vs "Set, not checked yet" badges, and refusal durability
  // across both queued and in-flight background polls.
  let sentBody: unknown = null;
  let valueAtSendTime: string | null = null;
  let actionResponse: { status: number; body: Record<string, unknown> } = {
    status: 200,
    body: { ok: true, state: 'works', message: 'Connected', generation: 2 },
  };
  let releaseAction: (() => void) | null = null;
  let holdAction = false;
  let actionStarted!: () => void;
  const actionStartedGate = new Promise<void>((resolve) => {
    actionStarted = resolve;
  });
  let pollGen = 1;
  let redrawCount = 0;
  const liveAgentsVerified = {
    ...agents,
    keySources: {
      ...agents.keySources,
      TEMRAX_OPENAI_API_KEY: 'key_file',
      TEMRAX_GOOGLE_API_KEY: 'key_file',
    },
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
      agents: liveAgentsVerified,
    }),
  };
  const docEl = { dataset: {} as Record<string, string> };
  const liveDoc = {
    documentElement: docEl,
    hidden: true,
    activeElement: null as unknown,
    getElementById: (id: string) => (id === 'live-status' ? statusEl : dataEl),
    querySelector: () => null,
    querySelectorAll: (sel: string) =>
      sel === 'input[type="password"]' && inputRef ? [inputRef] : [],
    createElement: makeNode,
  };
  const sessionMap = new Map<string, string>([['temrax-ui', 'r'.repeat(43)]]);
  let panelResult: unknown = null;
  const pollHolder: { fn: (() => void) | null } = { fn: null };
  runInNewContext(
    `${liveJs}
     void connectPage((first, live) => {
       const LIVE = live;
       ${source}
       let currentAgents = first.agents;
       RT_STATE.keyFor = 'openai';
       const redraw = () => {
         onRedraw();
         setPanel(rtKeysPanel(currentAgents));
       };
       function show() {
         redraw();
       }
       redraw();
       return (patch) => {
         if (patch?.agents) currentAgents = patch.agents;
         redraw();
       };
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
      setTimeout: (fn: () => void) => {
        pollHolder.fn = fn;
        return 1;
      },
      clearTimeout: () => {},
      setInterval: () => 0,
      performance: { now: () => 0 },
      AbortSignal,
      onRedraw: () => {
        redrawCount += 1;
      },
      setPanel: (p: unknown) => {
        panelResult = p;
      },
      fetch: async (path: string, init: { body: string }) => {
        const parsed = JSON.parse(init.body);
        if (path === '/state') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ generation: pollGen, stale: false, refreshing: false }),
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
          if (holdAction) {
            actionStarted();
            await new Promise<void>((resolve) => {
              releaseAction = resolve;
            });
          }
          return {
            ok: actionResponse.status === 200,
            status: actionResponse.status,
            json: async () => actionResponse.body,
          };
        }
        throw new Error(`unexpected path ${path}`);
      },
    },
  );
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
  // Verified openai key shows "Works"; unverified google key_file entry shows "Set, not checked yet".
  const renderedText = JSON.stringify(panelResult);
  assert.match(renderedText, /"Works"/u);
  assert.match(renderedText, /"Set, not checked yet"/u);
  assert.match(renderedText, /Enter it hidden here or in your terminal/u);
  assert.doesNotMatch(renderedText, /never enters this page/u);

  // live.js clears password inputs on disconnect/pagehide, defers redraws while typing or checking,
  // and keeps the session alive on structured 403 or TimeoutError.
  const liveSource = readFileSync(new URL('../src/ui/page/live.js', import.meta.url), 'utf8');
  assert.match(liveSource, /clearPasswordInputs\(\)/u);
  assert.match(liveSource, /hasActiveInteraction\(\)/u);
  assert.match(liveSource, /response\.status === 403 && !body\?\.code/u);
  assert.match(liveSource, /error\?\.name === 'TimeoutError'/u);

  // Submit while an in-flight key check runs AND a background poll arrives mid-check:
  // input clears immediately, poll is deferred while keyActionInFlight > 0, then on 422 refusal
  // flushPending() redraws the live DOM with the refusal text still rendered!
  input.value = CANARY_A;
  holdAction = true;
  actionResponse = {
    status: 422,
    body: { ok: false, code: 'key_refused', message: 'Not connected: OpenAI refuses this key.' },
  };
  const saveBtn = findAll(
    panelResult,
    (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === 'key-set',
  )[0]!;
  for (const fn of (saveBtn.listeners as Record<string, (() => void)[]>).click ?? []) fn();
  await actionStartedGate;
  assert.equal(input.value, '');
  assert.equal(valueAtSendTime, '');
  // Submitting triggers a state-driven busy redraw; subsequent background polls stay deferred while keyActionInFlight > 0.
  const redrawsAfterSubmit = redrawCount;
  assert.match(JSON.stringify(panelResult), /Checking and storing key…/u);
  pollGen = 2;
  pollHolder.fn?.();
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(redrawCount, redrawsAfterSubmit);
  // Release the 422 refusal -> feedback saved via onFeedback, flushPending() redraws with refusal visible!
  (releaseAction as (() => void) | null)?.();
  for (let i = 0; i < 15; i += 1) await new Promise((r) => setImmediate(r));
  assert.deepEqual(sentBody, {
    generation: 1,
    payload: {
      kind: 'set',
      vendor: 'openai',
      expectedName: 'TEMRAX_OPENAI_API_KEY',
      key: CANARY_A,
      check: true,
    },
  });
  assert.ok(redrawCount > redrawsAfterSubmit);
  assert.match(JSON.stringify(panelResult), /Not connected: OpenAI refuses this key\./u);

  // packages/cli/README.md no longer claims keys come "from nowhere else".
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.doesNotMatch(readme, /from nowhere else/u);
  assert.match(readme, /enter the\s+key on the live page/u);
});

test('d1: external edit to ~/.temrax/keys.env while project is quiet clears Works on next /state poll', async (t) => {
  const transport: Host['transport'] = async () =>
    new Response('{"data":[],"has_more":false,"models":[]}', { status: 200 });
  const project = makeProject(t, verifyOnly);
  const live = await openLiveKeysSession(project, { transport });
  t.after(() => live.page.stop());

  const setRes = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: live.generation,
      payload: {
        kind: 'set',
        vendor: 'openai',
        expectedName: 'TEMRAX_OPENAI_API_KEY',
        key: CANARY_A,
        check: true,
      },
    }),
  });
  assert.equal(setRes.status, 200);
  const setBody = (await setRes.json()) as {
    generation: number;
    agents: { verifiedKeys?: string[] };
  };
  assert.deepEqual(setBody.agents.verifiedKeys, ['TEMRAX_OPENAI_API_KEY']);

  // Keep repository completely quiet; replace ~/.temrax/keys.env directly on disk with unchecked key B.
  const keyFile = placesOf(live.host.home).keyFile;
  await new Promise((r) => setTimeout(r, 25));
  writeFileSync(keyFile, `TEMRAX_OPENAI_API_KEY=${CANARY_B}\n`, 'utf8');

  const stateRes = await fetch(live.origin + '/state', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({ since: setBody.generation }),
  });
  assert.equal(stateRes.status, 200);
  const stateText = await stateRes.text();
  assertNoSecretTrace(stateText, CANARY_A);
  assertNoSecretTrace(stateText, CANARY_B);
  const nextState = JSON.parse(stateText) as { generation: number };
  assert.ok(
    nextState.generation > setBody.generation,
    `expected generation > ${setBody.generation}, got ${nextState.generation}`,
  );
  const snapRes = await fetch(live.origin + '/snapshot', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({ generation: nextState.generation }),
  });
  assert.equal(snapRes.status, 200);
  const snapText = await snapRes.text();
  assertNoSecretTrace(snapText, CANARY_A);
  assertNoSecretTrace(snapText, CANARY_B);
  const snap = JSON.parse(snapText) as PageData;
  assert.equal(snap.agents?.keySources.TEMRAX_OPENAI_API_KEY, 'key_file');
  assert.equal(snap.agents?.verifiedKeys, undefined);

  // Another /state poll without further key-file edits stays at the exact same generation.
  const quietRes = await fetch(live.origin + '/state', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({ since: nextState.generation }),
  });
  assert.equal(quietRes.status, 200);
  const quietState = (await quietRes.json()) as { generation: number };
  assert.equal(quietState.generation, nextState.generation);

  // Externally removing ~/.temrax/keys.env while the project is quiet updates keySources to not_set.
  rmSync(keyFile, { force: true });
  const removedRes = await fetch(live.origin + '/state', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({ since: nextState.generation }),
  });
  assert.equal(removedRes.status, 200);
  const removedState = (await removedRes.json()) as { generation: number };
  assert.ok(removedState.generation > nextState.generation);
  const removedSnapRes = await fetch(live.origin + '/snapshot', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({ generation: removedState.generation }),
  });
  assert.equal(removedSnapRes.status, 200);
  const removedSnap = (await removedSnapRes.json()) as PageData;
  assert.equal(removedSnap.agents?.keySources.TEMRAX_OPENAI_API_KEY, 'not_set');
  assert.equal(removedSnap.agents?.verifiedKeys, undefined);
});

test('d2: reassigning a confirmed custom key name to another vendor drops Works for the new vendor', async (t) => {
  const transport: Host['transport'] = async () =>
    new Response('{"data":[],"has_more":false,"models":[]}', { status: 200 });
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.schemaVersion = 10;
  cfg.credentials = { names: [{ provider: 'openai', name: 'TEMRAX_CUSTOM_SHARED' }] };
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

  const live = await openLiveKeysSession(project, { transport });
  t.after(() => live.page.stop());

  const setRes = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: live.auth,
    body: JSON.stringify({
      generation: live.generation,
      payload: {
        kind: 'set',
        vendor: 'openai',
        expectedName: 'TEMRAX_CUSTOM_SHARED',
        key: CANARY_A,
        check: true,
      },
    }),
  });
  assert.equal(setRes.status, 200);
  const setBody = (await setRes.json()) as { agents: { verifiedKeys?: string[] } };
  assert.deepEqual(setBody.agents.verifiedKeys, ['TEMRAX_CUSTOM_SHARED']);

  // Reassign TEMRAX_CUSTOM_SHARED from openai to google in temrax.config.json without changing keys.env.
  cfg.credentials = {
    names: [
      { provider: 'openai', name: 'TEMRAX_OPENAI_SECOND' },
      { provider: 'google', name: 'TEMRAX_CUSTOM_SHARED' },
    ],
  };
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  const refreshed = await agentsModel(
    { repository: project.folder, git },
    live.host,
    live.verifiedKeys,
  );
  assert.equal(refreshed.keySources.TEMRAX_CUSTOM_SHARED, 'key_file');
  assert.equal(
    refreshed.verifiedKeys,
    undefined,
    'Google must never inherit Works confirmation from OpenAI',
  );
});

test('d3: terminal keys set refuses CODEX_SANDBOX while terminal keys remove shares removal and stays allowed', async (t) => {
  const project = makeProject(t, verifyOnly);
  const keyFile = placesOf(project.host.home).keyFile;
  let prompted = false;
  const sandboxHost: Host = {
    ...project.host,
    environment: { ...project.host.environment, CODEX_SANDBOX: '1' },
    terminal: () => ({
      show: () => {},
      ask: async () => null,
      askHidden: async () => {
        prompted = true;
        return CANARY_A;
      },
    }),
    write: () => {},
  };

  await assert.rejects(
    () => keys(['set', 'openai', '--repository', project.folder], sandboxHost),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code: string }).code === 'terminal_required',
  );
  assert.equal(prompted, false, 'terminal keys set must refuse CODEX_SANDBOX before prompting');

  // Seed key file via non-sandbox live store, then confirm terminal keys remove works under CODEX_SANDBOX too.
  const normalHost: Host = {
    ...project.host,
    transport: async () => new Response('{"data":[]}', { status: 200 }),
    terminal: () => ({
      show: () => {},
      ask: async () => null,
      askHidden: async () => CANARY_A,
    }),
    write: () => {},
  };
  assert.equal(
    await keys(['set', 'openai', '--no-check', '--repository', project.folder], normalHost),
    EXIT.passed,
  );
  assert.match(readFileSync(keyFile, 'utf8'), /TEMRAX_OPENAI_API_KEY=/u);

  const lines: string[] = [];
  const removeExit = await keys(['remove', 'openai', '--repository', project.folder], {
    ...sandboxHost,
    write: (line) => lines.push(line),
  });
  assert.equal(removeExit, EXIT.passed);
  assert.match(
    lines.join('\n'),
    /TEMRAX_OPENAI_API_KEY is no longer in ~\/\.temrax\/keys\.env\. The key itself stays valid until you withdraw it at OpenAI\./u,
  );
});

test('d5: POST /action/keys rejects bodies larger than 8 KiB with 403 empty body and zero side effects', async (t) => {
  let vendorCalls = 0;
  const transport: Host['transport'] = async () => {
    vendorCalls += 1;
    return new Response('{"data":[]}', { status: 200 });
  };
  const project = makeProject(t, verifyOnly);
  const live = await openLiveKeysSession(project, { transport });
  t.after(() => live.page.stop());

  const oversized = JSON.stringify({
    generation: live.generation,
    payload: {
      kind: 'set',
      vendor: 'openai',
      expectedName: 'TEMRAX_OPENAI_API_KEY',
      key: 'k'.repeat(9_000),
      check: true,
    },
  });
  assert.ok(Buffer.byteLength(oversized, 'utf8') > 8 * 1024);
  const res = await fetch(live.origin + '/action/keys', {
    method: 'POST',
    headers: live.auth,
    body: oversized,
  });
  assert.equal(res.status, 403);
  assert.equal((await res.text()).length, 0);
  assert.equal(vendorCalls, 0);
  assert.equal(existsSync(placesOf(live.host.home).keyFile), false);
});

test('d11: skipped syncKeyStatus during a concurrent 422 key refusal retries on the next /state poll and clears Works', async (t) => {
  let rejectNextVendor = false;
  let vendorStartedResolve!: () => void;
  const vendorStarted = new Promise<void>((resolve) => {
    vendorStartedResolve = resolve;
  });
  let releaseVendor!: () => void;
  const vendorGate = new Promise<void>((resolve) => {
    releaseVendor = resolve;
  });
  const transport: Host['transport'] = async () => {
    if (rejectNextVendor) {
      vendorStartedResolve();
      await vendorGate;
      return new Response('unauthorized', { status: 401 });
    }
    return new Response('{"data":[],"has_more":false,"models":[]}', { status: 200 });
  };
  const project = makeProject(t, verifyOnly);
  const host: Host = { ...project.host, transport };
  const verifiedKeys = createVerifiedKeyStore();
  const baseActions = liveActionsFor(host, project.folder, git, verifiedKeys);

  let holdFirstSync = false;
  let syncStartedResolve!: () => void;
  const syncStarted = new Promise<void>((resolve) => {
    syncStartedResolve = resolve;
  });
  let releaseSync!: () => void;
  const syncGate = new Promise<void>((resolve) => {
    releaseSync = resolve;
  });
  let syncFinishedDuringActionResolve!: () => void;
  const syncFinishedDuringAction = new Promise<void>((resolve) => {
    syncFinishedDuringActionResolve = resolve;
  });

  const wrappedActions = {
    ...baseActions,
    syncKeyStatus() {
      const pending = baseActions.syncKeyStatus?.() ?? null;
      if (!pending || !holdFirstSync) return pending;
      holdFirstSync = false;
      syncStartedResolve();
      return (async () => {
        const result = await pending;
        await syncGate;
        setImmediate(() => syncFinishedDuringActionResolve());
        return result;
      })();
    },
  };

  const agents = await agentsModel({ repository: project.folder, git }, host, verifiedKeys);
  const page = await startLivePage(liveShell(), undefined, wrappedActions);
  t.after(() => page.stop());
  page.publish({
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'd11-race', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents,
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

  // 1. Store and check Key A -> Works at generation 2.
  const setA = (await (
    await fetch(origin + '/action/keys', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        generation: s0.generation,
        payload: {
          kind: 'set',
          vendor: 'openai',
          expectedName: 'TEMRAX_OPENAI_API_KEY',
          key: CANARY_A,
          check: true,
        },
      }),
    })
  ).json()) as { generation: number; agents: { verifiedKeys?: string[] } };
  assert.deepEqual(setA.agents.verifiedKeys, ['TEMRAX_OPENAI_API_KEY']);

  // 2. External writer replaces keys.env with unchecked Key B.
  await new Promise((r) => setTimeout(r, 25));
  writeFileSync(placesOf(host.home).keyFile, `TEMRAX_OPENAI_API_KEY=${CANARY_B}\n`, 'utf8');

  // 3. /state poll starts syncKeyStatus; while it is reading, Save Key C enters vendor check (actionInFlight === 1).
  holdFirstSync = true;
  const overlappingPoll = fetch(origin + '/state', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ since: setA.generation }),
  });
  await syncStarted;

  rejectNextVendor = true;
  const refusingSaveC = fetch(origin + '/action/keys', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      generation: setA.generation,
      payload: {
        kind: 'set',
        vendor: 'openai',
        expectedName: 'TEMRAX_OPENAI_API_KEY',
        key: `${CANARY_B}-refused-c`,
        check: true,
      },
    }),
  });
  await vendorStarted;

  // Let syncKeyStatus finish WHILE Key C's 422 check is still in flight -> live-service drops its publish.
  releaseSync();
  await syncFinishedDuringAction;
  const overlapRes = (await (await overlappingPoll).json()) as { generation: number };
  assert.equal(overlapRes.generation, setA.generation);

  // Finish Key C with 422 refusal.
  releaseVendor();
  const cRes = await refusingSaveC;
  assert.equal(cRes.status, 422);

  // 4. Next /state poll MUST retry syncKeyStatus, advance generation, and clear Works for Key B!
  const retryPoll = (await (
    await fetch(origin + '/state', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ since: setA.generation }),
    })
  ).json()) as { generation: number };
  assert.ok(
    retryPoll.generation > setA.generation,
    `expected generation > ${setA.generation} after skipped sync retry, got ${retryPoll.generation}`,
  );
  const snap = (await (
    await fetch(origin + '/snapshot', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ generation: retryPoll.generation }),
    })
  ).json()) as PageData;
  assert.equal(snap.agents?.keySources.TEMRAX_OPENAI_API_KEY, 'key_file');
  assert.equal(snap.agents?.verifiedKeys, undefined);
});

test('P90 #1 and c point 7 on keys: exact Connect wording, sequential Agents -> Router -> Key across stale_generation, and refusal when credentials.names changed', async (t) => {
  let vendorCalls = 0;
  const transport: Host['transport'] = async () => {
    vendorCalls += 1;
    return new Response('{"data":[],"has_more":false,"models":[]}', { status: 200 });
  };
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const host: Host = { ...project.host, transport };
  const verifiedKeys = createVerifiedKeyStore();
  const makeSnap = (agents: PageData['agents']): PageData => ({
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'c7-keys', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents,
  });

  const initialAgents = await agentsModel({ repository: project.folder, git }, host, verifiedKeys);
  const page = await startLivePage(
    liveShell(),
    undefined,
    liveActionsFor(host, project.folder, git, verifiedKeys),
  );
  t.after(() => page.stop());
  page.publish(makeSnap(initialAgents));

  const url = new URL(page.address);
  const origin = url.origin;
  const openCode = url.hash.slice('#open='.length);
  const liveJs = readFileSync(new URL('../src/ui/page/live.js', import.meta.url), 'utf8');
  const realFetch = globalThis.fetch;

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
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (!node || typeof node !== 'object') return '';
    const children = (node as { children?: unknown[] }).children;
    return Array.isArray(children) ? children.map(textOf).join('') : '';
  };

  type KeyLiveApi = {
    saveAgents: (p: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
    applyKey: (p: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
    publishAgents: (a: unknown, g: number) => void;
    renderKeyEntry: (opts: Record<string, unknown>) => unknown;
  };
  const holder: { api: KeyLiveApi | null } = { api: null };
  await runInNewContext(
    `(async () => {
      ${liveJs};
      await connectPage((_data, liveApi) => {
        onApi(liveApi);
        return () => {};
      }, 'temrax ui');
    })()`,
    {
      document: {
        documentElement: { dataset: {} as Record<string, string> },
        hidden: false,
        activeElement: null,
        getElementById: () => ({ textContent: '' }),
        querySelector: () => null,
        querySelectorAll: () => [],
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
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 0,
      requestAnimationFrame: (cb: () => void) => cb(),
      fetch: async (path: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set('origin', origin);
        return realFetch(origin + path, { ...init, headers });
      },
      onApi: (api: KeyLiveApi) => {
        holder.api = api;
      },
    },
  );

  const api = holder.api!;
  assert.ok(api);

  // P90 #1 exact Connect wording check.
  const h = (tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]) => {
    const n = makeNode(tag);
    for (const [k, v] of Object.entries(attrs ?? {})) {
      if (v !== undefined && v !== null && v !== false) n.setAttribute(k, String(v));
    }
    n.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined));
    return n;
  };
  const keyPanel = api.renderKeyEntry({
    vendor: 'openai',
    keyName: 'TEMRAX_OPENAI_API_KEY',
    label: 'OpenAI',
    canRemove: false,
    feedback: null,
    onFeedback: () => {},
    h,
    code: (text: string) => h('code', null, text),
    show: () => {},
  });
  assert.ok(
    textOf(keyPanel).includes(
      'Connect OpenAI. Your key stays hidden and the field clears when you submit it. “Save and check” asks OpenAI to check the key. “Save without checking” skips that step. Temrax saves the key only in ~/.temrax/keys.env.',
    ),
    textOf(keyPanel),
  );

  // Sequential Agents Save -> watcher bump -> Router Save -> watcher bump -> Key Save (all succeed!).
  const fp0 = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  const s1 = await api.saveAgents({
    kind: 'set',
    expect: fp0,
    edits: [{ agent: 'worker', models: ['gpt-6.1-sol:high'] }],
    confirmed: true,
  });
  assert.equal(s1.status, 200);
  api.publishAgents(s1.body.agents, s1.body.generation as number);

  page.publish(
    makeSnap(await agentsModel({ repository: project.folder, git }, host, verifiedKeys)),
  );
  const fp1 = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  const s2 = await api.saveAgents({
    kind: 'set',
    expect: fp1,
    timeoutMinutes: 25,
    confirmed: true,
  });
  assert.equal(s2.status, 200);
  api.publishAgents(s2.body.agents, s2.body.generation as number);

  page.publish(
    makeSnap(await agentsModel({ repository: project.folder, git }, host, verifiedKeys)),
  );
  const k1 = await api.applyKey({
    kind: 'set',
    vendor: 'openai',
    expectedName: 'TEMRAX_OPENAI_API_KEY',
    key: CANARY_A,
    check: true,
  });
  assert.equal(k1.status, 200, JSON.stringify(k1));
  assert.equal(vendorCalls, 1);
  api.publishAgents(k1.body.agents, k1.body.generation as number);

  // Editor renames OpenAI's credential in temrax.config.json -> watcher bumps generation -> Key Save with old expectedName refuses 409 without retrying or calling vendor!
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.schemaVersion = 10;
  cfg.credentials = { names: [{ provider: 'openai', name: 'TEMRAX_OPENAI_RENAMED' }] };
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  page.publish(
    makeSnap(await agentsModel({ repository: project.folder, git }, host, verifiedKeys)),
  );

  const kRefused = await api.applyKey({
    kind: 'set',
    vendor: 'openai',
    expectedName: 'TEMRAX_OPENAI_API_KEY',
    key: CANARY_B,
    check: true,
  });
  assert.equal(kRefused.status, 409, JSON.stringify(kRefused));
  assert.equal(vendorCalls, 1, 'changed expectedName must not retry or call vendor');
  assert.doesNotMatch(readFileSync(placesOf(host.home).keyFile, 'utf8'), new RegExp(CANARY_B, 'u'));
});

test('d pre2: key feedback survives concurrent Look up again redraws in both arrival orders (refused and stored-not-checked)', async (t) => {
  const project = makeProject(t, verifyOnly);
  const agents = await agentsModel({ repository: project.folder, git }, project.host);
  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const source = ['parts.js', 'overview.js', 'router.js', 'agents.js', 'live.js']
    .map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
    .join('\n');

  const makeNode = (tag: string) => ({
    tag,
    attrs: {} as Record<string, string>,
    children: [] as unknown[],
    listeners: {} as Record<string, ((ev?: unknown) => void)[]>,
    value: '',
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
  const findAll = (root: unknown, pred: (n: Record<string, unknown>) => boolean) => {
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
  };

  for (const order of ['refresh-first', 'key-first'] as const) {
    for (const outcome of ['refused-422', 'stored-unchecked-200'] as const) {
      let currentPanel: unknown = null;
      let resolveKey!: (res: unknown) => void;
      let resolveRefresh!: (res: unknown) => void;
      const dataEl = {
        textContent: JSON.stringify({
          format: 'temrax-ui/1',
          generatedAt: '2030-01-01T00:00:00.000Z',
          project: { name: 'd-pre2-order' },
          journal: { state: 'collected' },
          cost: null,
          agents,
        }),
      };
      const renderHolder: { fn: (() => void) | null } = { fn: null };
      const vm = await runInNewContext(
        `(async () => {
          let LIVE = null;
          ${source};
          function renderPanel() {
            setPanel(rtKeysPanel(DATA.agents));
          }
          setRender(renderPanel);
          RT_STATE.keyFor = 'openai';
          await connectPage((data, liveApi) => {
            Object.assign(DATA, data);
            LIVE = liveApi;
            renderPanel();
            return (patch) => {
              Object.assign(DATA, patch);
              renderPanel();
            };
          }, 'temrax ui');
          return {
            startRefresh: () => agRunModelsRefresh(),
          };
        })()`,
        {
          document: {
            documentElement: { dataset: {} as Record<string, string> },
            hidden: false,
            activeElement: null,
            getElementById: (id: string) => (id === 'live-status' ? { textContent: '' } : dataEl),
            querySelector: () => null,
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
          setTimeout: () => 1,
          clearTimeout: () => {},
          setInterval: () => 0,
          requestAnimationFrame: (cb: () => void) => cb(),
          setPanel: (p: unknown) => {
            currentPanel = p;
          },
          setRender: (fn: () => void) => {
            renderHolder.fn = fn;
          },
          show: () => renderHolder.fn?.(),
          standing: () => null,
          addArea: () => {},
          arrow: () => null,
          fetch: async (path: string) => {
            if (path === '/state') {
              return {
                ok: true,
                status: 200,
                json: async () => ({ generation: 1, stale: false, refreshing: false }),
              };
            }
            if (path === '/snapshot') {
              return { ok: true, status: 200, json: async () => JSON.parse(dataEl.textContent) };
            }
            if (path === '/action/models-refresh') {
              const res = await new Promise<{ status: number; body: unknown }>((resolve) => {
                resolveRefresh = resolve as (r: unknown) => void;
              });
              return { ok: res.status === 200, status: res.status, json: async () => res.body };
            }
            if (path === '/action/keys') {
              const res = await new Promise<{ status: number; body: unknown }>((resolve) => {
                resolveKey = resolve as (r: unknown) => void;
              });
              return { ok: res.status === 200, status: res.status, json: async () => res.body };
            }
            throw new Error(`unexpected path ${path}`);
          },
        },
      );

      // Start "Look up again" AND submit key concurrently.
      const refreshPromise = vm.startRefresh();
      const input = findAll(currentPanel, (n) => n.tag === 'input')[0] as { value: string };
      input.value = CANARY_A;
      const btnAttr = outcome === 'refused-422' ? 'key-set' : 'key-set-nocheck';
      const btn = findAll(
        currentPanel,
        (n) => (n.attrs as Record<string, string>)?.['data-live-action'] === btnAttr,
      )[0] as { listeners: Record<string, (() => void)[]> };
      for (const fn of btn.listeners.click ?? []) fn();
      await new Promise((r) => setImmediate(r));

      const keyResponse =
        outcome === 'refused-422'
          ? {
              status: 422,
              body: {
                ok: false,
                code: 'key_refused',
                message: 'Not connected: OpenAI refuses this key.',
              },
            }
          : {
              status: 200,
              body: {
                ok: true,
                vendor: 'openai',
                name: 'TEMRAX_OPENAI_API_KEY',
                state: 'set',
                environmentOverrides: false,
                message:
                  'OpenAI was not asked about this key.\nTEMRAX_OPENAI_API_KEY is in ~/.temrax/keys.env, which only you can read.',
              },
            };
      const refreshResponse = {
        status: 200,
        body: { ok: true, generation: 2, results: [], agents },
      };

      if (order === 'refresh-first') {
        resolveRefresh(refreshResponse);
        await refreshPromise;
        // Drawer was replaced by Look up again's publishAgents while key request is still in flight; busy state stays visible on the NEW drawer.
        assert.match(
          JSON.stringify(currentPanel),
          outcome === 'refused-422' ? /Checking and storing key…/u : /Storing key…/u,
          `${order}/${outcome}`,
        );
        resolveKey(keyResponse);
        for (let i = 0; i < 15; i += 1) await new Promise((r) => setImmediate(r));
      } else {
        resolveKey(keyResponse);
        for (let i = 0; i < 15; i += 1) await new Promise((r) => setImmediate(r));
        resolveRefresh(refreshResponse);
        await refreshPromise;
      }

      const rendered = JSON.stringify(currentPanel);
      if (outcome === 'refused-422') {
        assert.match(rendered, /Not connected: OpenAI refuses this key\./u, `${order}/${outcome}`);
      } else {
        assert.match(rendered, /OpenAI was not asked about this key\./u, `${order}/${outcome}`);
      }
    }
  }
});

test('P116: secret length check inspects human sentences only while value slices check the entire snapshot', () => {
  const len = String(CANARY_A.length);
  const cleanSnapshot = JSON.stringify({
    generation: Number(len),
    overview: {
      agents: {
        report: { workingFolder: { state: 'read', fingerprint: `a${len}f9c2b810` } },
        hints: [{ cause: 'No key set.', next: 'Enter a key.' }],
      },
      journal: { state: 'collected', message: null },
    },
  });
  assert.doesNotThrow(() => assertNoSecretTrace(cleanSnapshot, CANARY_A));
  assert.throws(
    () =>
      assertNoSecretTrace(
        JSON.stringify({ ok: false, message: `Refused key of length ${len}.` }),
        CANARY_A,
      ),
    /secret length leaked/u,
  );
  assert.throws(
    () =>
      assertNoSecretTrace(
        JSON.stringify({
          overview: {
            agents: { report: { workingFolder: { fingerprint: CANARY_A.slice(4, 12) } } },
          },
        }),
        CANARY_A,
      ),
    /8-char slice leaked/u,
  );
});

test('d lost-answer: /action/keys never retries after dropped, truncated, or timed-out answers (protecting second-session keys), while stale_generation still retries once', async (t) => {
  const transport: Host['transport'] = async () =>
    new Response('{"data":[],"has_more":false,"models":[]}', { status: 200 });
  const project = makeProject(t, verifyOnly);
  const live = await openLiveKeysSession(project, { transport });
  t.after(() => live.page.stop());

  const keyFile = placesOf(live.host.home).keyFile;
  const pageDir = new URL('../src/ui/page/', import.meta.url);
  const liveJs = readFileSync(new URL('live.js', pageDir), 'utf8');
  const realFetch = globalThis.fetch;

  const docEl = { dataset: {} as Record<string, string> };
  const statusEl = { textContent: '' };
  const activeTimers = new Map<number, { cb: () => void; ms: number }>();
  let nextTimerId = 1;
  let keyPosts = 0;
  let lastRealKeyStatus: number | null = null;
  let faultOnKeyPost = 1;
  const observed: { agents: PageData['agents'] | null } = { agents: null };
  type KeyFault = 'none' | 'drop' | 'truncate' | 'timeout';
  let keyFault: KeyFault = 'none';
  let afterKeyWrite: (() => Promise<void>) | null = null;

  type KeysLiveApi = {
    isConnected: () => boolean;
    applyKey: (p: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
    publishAgents: (a: unknown, g: number) => void;
  };
  let apiRef: KeysLiveApi | null = null;

  // Open a fresh page session via connectPage against the real local service.
  const page2 = await startLivePage(
    liveShell(),
    undefined,
    liveActionsFor(live.host, project.folder, git, live.verifiedKeys),
  );
  t.after(() => page2.stop());
  const initialAgents = await agentsModel(
    { repository: project.folder, git },
    live.host,
    live.verifiedKeys,
  );
  const snapOf = (agents: PageData['agents']): PageData => ({
    format: 'temrax-ui/1',
    generatedAt: '2030-01-01T00:00:00.000Z',
    project: { name: 'd-lost-answer', github: null },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    overview: null,
    cost: null,
    agents,
  });
  page2.publish(snapOf(initialAgents));
  const url = new URL(page2.address);
  const origin = url.origin;
  const openCode = url.hash.slice('#open='.length);

  await runInNewContext(
    `(async () => {
      ${liveJs};
      await connectPage((data, liveApi) => {
        onUpdate(data.agents);
        onConnected(liveApi);
        return (patch) => {
          if (patch?.agents) onUpdate(patch.agents);
        };
      }, 'temrax ui');
    })()`,
    {
      document: {
        documentElement: docEl,
        hidden: false,
        activeElement: null,
        getElementById: (id: string) =>
          id === 'live-status' ? statusEl : { textContent: JSON.stringify(snapOf(initialAgents)) },
        querySelector: () => null,
        querySelectorAll: () => [],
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
      onConnected: (api: KeysLiveApi) => {
        apiRef = api;
      },
      onUpdate: (agents: PageData['agents']) => {
        observed.agents = agents;
      },
      fetch: async (path: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set('origin', origin);
        if (path === '/action/keys') {
          keyPosts += 1;
          if (keyFault !== 'none' && keyPosts === faultOnKeyPost) {
            const mode = keyFault;
            const hook = afterKeyWrite;
            keyFault = 'none';
            afterKeyWrite = null;
            const realRes = await realFetch(origin + path, { ...init, headers });
            lastRealKeyStatus = realRes.status;
            if (hook) await hook();
            if (mode === 'drop') throw new TypeError('Failed to fetch');
            if (mode === 'timeout') {
              throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
            }
            return {
              ok: true,
              status: 200,
              json: async () => {
                throw new SyntaxError('Unexpected end of JSON input');
              },
            };
          }
        }
        return realFetch(origin + path, { ...init, headers });
      },
    },
  );

  const api = apiRef!;
  assert.ok(api && api.isConnected());

  // Seed initial CANARY_A key cleanly.
  const seed = await api.applyKey({
    kind: 'set',
    vendor: 'openai',
    expectedName: 'TEMRAX_OPENAI_API_KEY',
    key: CANARY_A,
    check: true,
  });
  assert.equal(seed.status, 200);
  api.publishAgents(seed.body.agents, seed.body.generation as number);
  assert.ok(readFileSync(keyFile, 'utf8').includes(`TEMRAX_OPENAI_API_KEY=${CANARY_A}`));

  // 1. Remove succeeds -> answer dropped -> second session writes CANARY_B -> page must NOT repeat Remove!
  keyPosts = 0;
  lastRealKeyStatus = null;
  keyFault = 'drop';
  afterKeyWrite = async () => {
    await new Promise((r) => setTimeout(r, 25));
    writeFileSync(keyFile, `TEMRAX_OPENAI_API_KEY=${CANARY_B}\n`, 'utf8');
  };
  const removeLost = await api.applyKey({
    kind: 'remove',
    vendor: 'openai',
    expectedName: 'TEMRAX_OPENAI_API_KEY',
  });
  assert.equal(lastRealKeyStatus, 200, 'initial remove must have completed on disk before drop');
  assert.equal(keyPosts, 1, 'dropped remove answer must never send a second POST');
  assert.equal(api.isConnected(), true);
  assert.equal(removeLost.body.message, 'The answer was lost. This is the current state.');
  assert.ok(
    readFileSync(keyFile, 'utf8').includes(`TEMRAX_OPENAI_API_KEY=${CANARY_B}`),
    'second session key must remain stored after dropped remove answer',
  );
  assert.equal(observed.agents?.keySources.TEMRAX_OPENAI_API_KEY, 'key_file');
  // Simulate the 5-second background poll running with the page alone.
  const pollAfterRemove = [...activeTimers.values()][0];
  assert.ok(pollAfterRemove);
  activeTimers.clear();
  await pollAfterRemove.cb();
  assert.equal(keyPosts, 1);
  assert.ok(readFileSync(keyFile, 'utf8').includes(`TEMRAX_OPENAI_API_KEY=${CANARY_B}`));

  // 2. Store (set) succeeds -> answer dropped, truncated, or timed out -> second session writes CANARY_B -> never overwritten back to CANARY_A!
  for (const mode of ['drop', 'truncate', 'timeout'] as const) {
    keyPosts = 0;
    lastRealKeyStatus = null;
    keyFault = mode;
    afterKeyWrite = async () => {
      await new Promise((r) => setTimeout(r, 25));
      writeFileSync(keyFile, `TEMRAX_OPENAI_API_KEY=${CANARY_B}\n`, 'utf8');
    };
    const setLost = await api.applyKey({
      kind: 'set',
      vendor: 'openai',
      expectedName: 'TEMRAX_OPENAI_API_KEY',
      key: CANARY_A,
      check: true,
    });
    assert.equal(
      lastRealKeyStatus,
      200,
      `${mode}: initial set must have completed on disk before fault`,
    );
    assert.equal(keyPosts, 1, `${mode}: lost set answer must never send a second POST`);
    assert.equal(api.isConnected(), true, mode);
    assert.equal(setLost.body.message, 'The answer was lost. This is the current state.', mode);
    assert.ok(
      readFileSync(keyFile, 'utf8').includes(`TEMRAX_OPENAI_API_KEY=${CANARY_B}`),
      `${mode}: second session key must not be overwritten back to CANARY_A`,
    );
    assert.equal(observed.agents?.keySources.TEMRAX_OPENAI_API_KEY, 'key_file', mode);
    assert.equal(observed.agents?.verifiedKeys, undefined, mode);
    const pollAfterSet = [...activeTimers.values()][0];
    assert.ok(pollAfterSet, mode);
    activeTimers.clear();
    await pollAfterSet.cb();
    assert.equal(keyPosts, 1, mode);
    assert.ok(readFileSync(keyFile, 'utf8').includes(`TEMRAX_OPENAI_API_KEY=${CANARY_B}`), mode);
  }

  // 3. Control: 409 stale_generation (server refused before acting) STILL retries /action/keys once cleanly!
  const refreshedAgents = await agentsModel(
    { repository: project.folder, git },
    live.host,
    live.verifiedKeys,
  );
  page2.publish(snapOf(refreshedAgents));
  keyPosts = 0;
  const staleRetry = await api.applyKey({
    kind: 'set',
    vendor: 'openai',
    expectedName: 'TEMRAX_OPENAI_API_KEY',
    key: CANARY_A,
    check: true,
  });
  assert.equal(staleRetry.status, 200);
  assert.equal(keyPosts, 2, 'stale_generation must still retry /action/keys once');
  assert.ok(readFileSync(keyFile, 'utf8').includes(`TEMRAX_OPENAI_API_KEY=${CANARY_A}`));
  api.publishAgents(staleRetry.body.agents, staleRetry.body.generation as number);

  // 4. stale_generation -> allowed single retry succeeds on disk, then loses its answer (drop, truncate, timeout):
  // refreshes AFTER the final POST (showing the post-write state, never the pre-write read) and sends NO third POST!
  for (const mode of ['drop', 'truncate', 'timeout'] as const) {
    // Seed key A cleanly before each sub-case.
    const reseed = await api.applyKey({
      kind: 'set',
      vendor: 'openai',
      expectedName: 'TEMRAX_OPENAI_API_KEY',
      key: CANARY_A,
      check: true,
    });
    assert.equal(reseed.status, 200, mode);
    api.publishAgents(reseed.body.agents, reseed.body.generation as number);
    assert.equal(observed.agents?.keySources.TEMRAX_OPENAI_API_KEY, 'key_file', mode);

    // Bump server generation so POST #1 hits 409 stale_generation; fault POST #2 (the single allowed retry) after Remove succeeds!
    const bumpAgents = await agentsModel(
      { repository: project.folder, git },
      live.host,
      live.verifiedKeys,
    );
    page2.publish(snapOf(bumpAgents));
    keyPosts = 0;
    lastRealKeyStatus = null;
    faultOnKeyPost = 2;
    keyFault = mode;
    afterKeyWrite = null;

    const retryLost = await api.applyKey({
      kind: 'remove',
      vendor: 'openai',
      expectedName: 'TEMRAX_OPENAI_API_KEY',
    });
    assert.equal(
      lastRealKeyStatus,
      200,
      `${mode}: retried remove must have completed before fault`,
    );
    assert.equal(keyPosts, 2, `${mode}: must send stale POST #1 + retry POST #2 and NO third POST`);
    assert.equal(api.isConnected(), true, mode);
    assert.equal(retryLost.body.message, 'The answer was lost. This is the current state.', mode);
    assert.equal(
      observed.agents?.keySources.TEMRAX_OPENAI_API_KEY,
      'not_set',
      `${mode}: page state must reflect post-write removal, not the pre-write read`,
    );
  }
});
