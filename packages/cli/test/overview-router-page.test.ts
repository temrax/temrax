// Tests for Overview (`#/overview`), Smart API Router (`#/router`), shared delivery helpers,
// and compact `overviewSummary` parity with `figures.js`. All names and values are invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { ownerMerges, resolveConfig } from '@temrax/core/config';
import { collectsAfterDelivery } from '@temrax/core/observation';
import { providerDataOf } from '@temrax/router';
import { applyTemplate } from '../src/agents/template.ts';
import { agentsText } from '../src/agents/text.ts';
import { EXIT } from '../src/outcome.ts';
import { agentsModel } from '../src/ui/agents-model.ts';
import type { CostModel, Outcome } from '../src/ui/cost-model.ts';
import { overviewSummary } from '../src/ui/overview-model.ts';
import { liveShell, renderPage, type PageData } from '../src/ui/page.ts';
import { example, makeProject, READY, verifyOnly } from './support/agents-world.ts';
import { dataOf } from './support/page.ts';
import { gitPath } from './support/world.ts';

const PAGE_DIR = new URL('../src/ui/page/', import.meta.url);
const readPage = (name: string) => readFileSync(new URL(name, PAGE_DIR), 'utf8');

interface FakeNode {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly listeners: Record<string, ((event: unknown) => void)[]>;
  readonly children: (FakeNode | string)[];
  readonly classList: { add(...names: string[]): void };
  readonly style: { setProperty(name: string, value: string): void };
  textContent: string;
  append(...items: (FakeNode | string)[]): void;
  setAttribute(name: string, value: string): void;
  addEventListener(name: string, fn: (event: unknown) => void): void;
  replaceChildren(...items: (FakeNode | string)[]): void;
  querySelector(selector: string): FakeNode | null;
  contains(target: unknown): boolean;
}

function makeNode(tag: string): FakeNode {
  const attrs: Record<string, string> = {};
  const listeners: Record<string, ((event: unknown) => void)[]> = {};
  const children: (FakeNode | string)[] = [];
  const node: FakeNode = {
    tag,
    attrs,
    listeners,
    children,
    classList: { add() {} },
    style: { setProperty() {} },
    append(...items) {
      children.push(...items);
    },
    setAttribute(name, value) {
      attrs[name] = String(value);
    },
    addEventListener(name, fn) {
      (listeners[name] ??= []).push(fn);
    },
    replaceChildren(...items) {
      children.length = 0;
      children.push(...items);
    },
    querySelector(selector) {
      if (selector.startsWith('.')) {
        const cls = selector.slice(1);
        return findAll(node, (n) => (n.attrs.class ?? '').split(/\s+/u).includes(cls))[0] ?? null;
      }
      return null;
    },
    contains() {
      return false;
    },
    get textContent(): string {
      return children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
    },
    set textContent(value: string) {
      children.length = 0;
      children.push(value);
    },
  };
  return node;
}

function findAll(node: FakeNode, pred: (n: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
  if (pred(node)) out.push(node);
  for (const child of node.children) {
    if (typeof child !== 'string') findAll(child, pred, out);
  }
  return out;
}

function renderInVm(data: PageData, expr: string) {
  const json = dataOf(renderPage(data));
  const dataEl = makeNode('script');
  dataEl.textContent = JSON.stringify(json);
  const fakeDocument = {
    getElementById: (id: string) => (id === 'data' ? dataEl : makeNode('div')),
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
  };
  const scripts = [
    'parts.js',
    'figures.js',
    'outcomes.js',
    'detail.js',
    'overview.js',
    'agents.js',
    'router.js',
  ]
    .map(readPage)
    .join('\n');
  let redrawCount = 0;
  const result = runInNewContext(`${scripts}\nfunction show() { __redraw(); }\n(${expr})`, {
    document: fakeDocument,
    __redraw: () => {
      redrawCount += 1;
    },
    Intl,
    Date,
    Math,
    Object,
    Array,
    Set,
    Map,
    JSON,
    String,
    Number,
    BigInt,
    URLSearchParams,
  });
  return { result, redrawCount };
}

function textOf(nodes: unknown): string {
  if (nodes == null || typeof nodes === 'boolean') return '';
  if (typeof nodes === 'string' || typeof nodes === 'number') return String(nodes);
  if (Array.isArray(nodes)) return nodes.map(textOf).join('\n');
  return (nodes as FakeNode).textContent;
}

const BASE_FACTS: PageData = {
  format: 'temrax-ui/1',
  generatedAt: '2026-12-30T01:50:00.000Z',
  project: { name: 'toy/repo', github: 'toy/repo' },
  journal: { state: 'collected', code: null, message: null, lastCollection: null },
  cost: null,
  overview: null,
  agents: null,
};

function makeOutcome(overrides: Partial<Outcome> & { readonly id: string }): Outcome {
  const { id, ...rest } = overrides;
  return {
    id,
    pullRequest: 1,
    state: 'verified',
    level: 'tests',
    reasons: [],
    queued: false,
    direct: true,
    landedAt: '2026-12-29T10:00:00.000Z',
    confirmedAt: '2026-12-29T10:00:00.000Z',
    refusedAt: null,
    lastUsageAt: '2026-12-29T09:50:00.000Z',
    startToLandedSeconds: 600,
    secondsByPhase: {},
    secondsWaited: {},
    sessionSeconds: {},
    spans: {},
    implementer: { model: 'toy-model', effort: 'high' },
    cost: {
      valued: 1,
      min: '1000000000',
      max: '1000000000',
      upper: 0,
      lower: 0,
      interval: false,
      gaps: {},
    },
    complete: true,
    begunBefore: false,
    reviewsKept: true,
    missing: {},
    headless: false,
    absence: { worker: 'unused', qa: 'unused', review: 'unused', other: 'unused' },
    demanded: [],
    notYet: [],
    work: [
      {
        role: 'implementer',
        name: null,
        caller: null,
        model: 'toy-model',
        effort: 'high',
        client: 'codex',
        runs: 1,
        priced: 1,
        paidBy: ['subscription'],
        billed: 1,
        switched: 0,
        tokens: { input: 100, cached: 0, output: 50, open: 0 },
        cost: {
          valued: 1,
          min: '1000000000',
          max: '1000000000',
          upper: 0,
          lower: 0,
          interval: false,
          gaps: {},
        },
        from: '2026-12-29T09:40:00.000Z',
        to: '2026-12-29T09:50:00.000Z',
        seconds: null,
        timed: 0,
      },
    ],
    findings: null,
    evidence: { verification: [], reviews: [], gate: [], merges: [] },
    ...rest,
  };
}

function makeCostModel(outcomes: readonly Outcome[], proofsStarted = true): CostModel {
  return {
    proofsStarted,
    outcomes,
    unbound: [],
    current: [],
    matrix: [],
    changes: [],
    earlier: 0,
    directCommits: 0,
    startKnown: true,
    setup: null,
    unfetched: 0,
    unnamed: false,
    timedOut: [],
    undecidableSharedUsage: 0,
  };
}

function makeAgentsData(overrides: Record<string, unknown> = {}) {
  const defaultReport = {
    command: 'agents',
    exit: 0,
    inEffect: {
      branch: 'origin/main',
      commit: 'a'.repeat(40),
      state: 'read',
      fingerprint: '111111111111',
      matrix: {
        schemaVersion: 11,
        gate: 'required',
        setup: 'review',
        matrix: [
          {
            agent: 'architect',
            set: {
              'claude-code': {
                callerModel: false,
                profiles: [
                  {
                    id: 'claude-arch',
                    provider: 'anthropic',
                    family: 'claude',
                    model: 'claude-opus-5-6',
                    effort: 'high',
                  },
                ],
              },
            },
          },
          {
            agent: 'review',
            set: {
              temrax: {
                callerModel: false,
                profiles: [
                  {
                    id: 'openai-review',
                    provider: 'openai',
                    family: 'gpt',
                    model: 'gpt-6.1-sol',
                    effort: 'xhigh',
                  },
                ],
              },
            },
          },
        ],
        agents: [
          {
            id: 'openai-review',
            provider: 'openai',
            family: 'gpt',
            model: 'gpt-6.1-sol',
            effort: 'xhigh',
            agent: 'review',
            duty: 'review',
            writtenBy: null,
            place: 1,
            required: 'repository',
            risks: [],
            access: {
              payments: ['api'],
              keyName: 'TEMRAX_OPENAI_API_KEY',
              ready: true,
              check: null,
              code: null,
            },
            priced: true,
            effortAccepted: true,
            refusal: null,
          },
        ],
        pairings: [],
        shares: [
          {
            provider: 'openai',
            operations: ['review'],
            sides: ['base', 'candidate'],
            attachments: false,
            withheld: [],
          },
        ],
        limits: { maxBudgetUsd: 10, budgetPolicy: 'stop', timeoutMs: 1_800_000 },
        hints: [],
      },
    },
    workingFolder: {
      state: 'read',
      fingerprint: '111111111111',
      differs: false,
      agentsDiffer: false,
      matrix: {
        schemaVersion: 11,
        gate: 'required',
        setup: 'review',
        matrix: [],
        agents: [
          {
            id: 'openai-review',
            provider: 'openai',
            family: 'gpt',
            model: 'gpt-6.1-sol',
            effort: 'xhigh',
            agent: 'review',
            duty: 'review',
            writtenBy: null,
            place: 1,
            required: 'repository',
            risks: [],
            access: {
              payments: ['api'],
              keyName: 'TEMRAX_OPENAI_API_KEY',
              ready: true,
              check: null,
              code: null,
            },
            priced: true,
            effortAccepted: true,
            refusal: null,
          },
        ],
        pairings: [],
        shares: [
          {
            provider: 'openai',
            operations: ['review'],
            sides: ['base', 'candidate'],
            attachments: false,
            withheld: [],
          },
        ],
        limits: { maxBudgetUsd: 10, budgetPolicy: 'stop', timeoutMs: 1_800_000 },
        hints: [],
      },
    },
    computer: {
      clients: { claude: true, codex: true, agy: false },
      subscriptions: ['anthropic', 'openai'],
      ci: false,
      keys: {
        TEMRAX_ANTHROPIC_API_KEY: 'not_set',
        TEMRAX_OPENAI_API_KEY: 'set',
        TEMRAX_GOOGLE_API_KEY: 'not_set',
      },
      checked: {},
    },
  };
  const defaultConfig = {
    schemaVersion: 11,
    operationMode: 'single-user',
    merge: 'owner',
    collectAfterDelivery: false,
    firstReviews: ['review'],
    hasWrittenBy: true,
    reviewRoleCount: 1,
    imageChecker: null,
    secondReviewRole: 'second-review',
    secondReviewTags: [],
    familyMode: 'cross-family',
    route: 'api-first',
    scope: 'repository',
    credentialNames: {
      anthropic: 'TEMRAX_ANTHROPIC_API_KEY',
      openai: 'TEMRAX_OPENAI_API_KEY',
      google: 'TEMRAX_GOOGLE_API_KEY',
    },
    knowsCriteria: true,
  };
  return {
    report: defaultReport,
    inEffectConfig: defaultConfig,
    workingConfig: {
      ...defaultConfig,
      exceedsSetups: false,
      writers: ['claude'],
      existingModels: [],
    },
    catalog: { retrievedAt: '2026-12-30', models: [] },
    providerEfforts: {},
    ...overrides,
  };
}

test('overviewSummary matches figuresOf, keeps USD recorded qualifier, counts Verified separately, shows Too few below 3 reviews, and renders identically without cost', () => {
  const reviewOk = {
    round: 1,
    role: 'review',
    status: 'finished',
    verdict: 'approve',
    findings: { blocker: 0, major: 0, minor: 0 },
    reviewer: { model: 'gpt-6.1-sol', effort: 'xhigh' },
    result: 'a'.repeat(64),
    at: '2026-12-29T09:55:00.000Z',
  } as const;
  const reviewAsk = { ...reviewOk, verdict: 'request_changes' as const, result: 'b'.repeat(64) };
  // Mixed outcomes: 8 verified (one partial so USD recorded applies), 1 proof_open landed, 1 earlier, 1 refused, 1 open; only 2 reviewed (1 asked for changes).
  const outcomes: Outcome[] = [
    makeOutcome({
      id: 'V1',
      complete: false,
      evidence: { verification: [], reviews: [reviewOk], gate: [], merges: [] },
    }),
    makeOutcome({
      id: 'V2',
      evidence: { verification: [], reviews: [reviewAsk, reviewOk], gate: [], merges: [] },
    }),
    ...Array.from({ length: 6 }, (_, i) => makeOutcome({ id: `V${i + 3}` })),
    makeOutcome({ id: 'OPEN_PROOF', state: 'proof_open' }),
    makeOutcome({ id: 'OLD', state: 'earlier' }),
    makeOutcome({
      id: 'REF',
      state: 'refused',
      landedAt: null,
      refusedAt: '2026-12-29T11:00:00.000Z',
    }),
    makeOutcome({ id: 'OPEN', state: 'open', landedAt: null }),
  ];
  const cost = makeCostModel(outcomes, true);
  const compact = overviewSummary(cost);
  assert.ok(compact);
  assert.equal(compact.verified, 8);
  assert.equal(compact.landed, 9);
  assert.equal(compact.proofOpen, 1);
  assert.equal(compact.oldCount, 1);
  assert.equal(compact.refused, 1);
  assert.equal(compact.open, 1);
  assert.equal(compact.allIn?.sure, false);
  assert.equal(compact.reviewedCount, 2);
  assert.equal(compact.askedForChangesCount, 1);
  assert.equal(compact.askedForChangesShare, null);

  const fromFull = textOf(
    renderInVm({ ...BASE_FACTS, cost, overview: compact }, 'ovFiguresPanel()').result,
  );
  const fromCompact = textOf(
    renderInVm({ ...BASE_FACTS, cost: null, overview: compact }, 'ovFiguresPanel()').result,
  );
  assert.equal(fromCompact, fromFull);
  // Keeps "USD recorded" qualifier, never a bare dollar sign
  assert.match(fromFull, /USD recorded/u);
  assert.doesNotMatch(fromFull, /\$\d/u);
  // 8 of 9 landed verified
  assert.match(fromFull, /8 of 9 landed/u);
  assert.match(fromFull, /1 change with checks passed, proof open/u);
  // Below 3 reviews shows Too few and 1 of 2, never 50 %
  assert.match(fromFull, /Too few/u);
  assert.match(fromFull, /1 of 2 reviewed outcomes/u);
  assert.doesNotMatch(fromFull, /50\s*%/u);

  // Empty project shows prose and zero fake 0s
  const emptyText = textOf(
    renderInVm(
      { ...BASE_FACTS, cost: makeCostModel([]), overview: overviewSummary(makeCostModel([])) },
      'ovFiguresPanel()',
    ).result,
  );
  assert.match(emptyText, /No deliveries yet/u);
  assert.doesNotMatch(emptyText, /\b0\b|\$0/u);

  // First-ever loading state shows honest loading text and zero fake 0s
  const loadingText = textOf(
    renderInVm(
      {
        ...BASE_FACTS,
        journal: { state: 'loading', code: null, message: null, lastCollection: null },
        cost: null,
        overview: null,
      },
      'ovFiguresPanel()',
    ).result,
  );
  assert.match(loadingText, /First collection running/u);
  assert.doesNotMatch(loadingText, /\b0\b|\$0/u);

  // Unreadable journal (e.g. config_refused) shows Unavailable and the reason, never "No deliveries yet" / "None recorded" / "No reviews yet"
  const unreadableText = textOf(
    renderInVm(
      {
        ...BASE_FACTS,
        journal: {
          state: 'unreadable',
          code: 'config_refused',
          message: 'temrax.config.json could not be accepted.',
          lastCollection: null,
        },
        cost: null,
        overview: null,
      },
      'ovFiguresPanel()',
    ).result,
  );
  assert.match(unreadableText, /Unavailable/u);
  assert.match(unreadableText, /config_refused/u);
  assert.match(unreadableText, /temrax\.config\.json could not be accepted\./u);
  assert.doesNotMatch(unreadableText, /No deliveries yet|None recorded|No reviews yet|\b0\b|\$0/u);

  // Not set up stays distinct from both unreadable and healthy empty
  const notSetUpText = textOf(
    renderInVm(
      {
        ...BASE_FACTS,
        journal: { state: 'not_set_up', code: null, message: null, lastCollection: null },
        cost: null,
        overview: null,
      },
      'ovFiguresPanel()',
    ).result,
  );
  assert.match(notSetUpText, /Not set up/u);
  assert.doesNotMatch(notSetUpText, /No deliveries yet|None recorded|No reviews yet|\b0\b|\$0/u);
});

test('Overview uses Set (never Connected), shows merge and collectAfterDelivery, groups hints with STOPS first, and never fakes 0 agents on refused config', () => {
  const agentsData = makeAgentsData();
  // Owner merge + collectAfterDelivery off + key Set never Connected
  const overviewNodes = renderInVm(
    { ...BASE_FACTS, agents: agentsData as unknown as PageData['agents'] },
    'drawOverview()',
  ).result;
  const text = textOf(overviewNodes);
  assert.match(text, /✓Set/u);
  assert.doesNotMatch(text, /Connected/u);
  assert.match(text, /You press merge/u);
  assert.match(text, /Collect after delivery/u);
  assert.match(text, /–Off/u);
  assert.match(text, /Verified requires every active criterion/u);

  // Grouped hints, one box per code, STOPS first
  const grouped = renderInVm(
    BASE_FACTS,
    `agGroupHints([
      { level: 'warning', code: 'subscription_not_personal', cause: 'OpenAI not allowed', next: 'Mark personal' },
      { level: 'blocking', code: 'delivery_mode', cause: 'Gate observing', next: 'Set required' },
      { level: 'warning', code: 'subscription_not_personal', cause: 'Google not allowed', next: 'Mark personal' },
      { level: 'warning', code: 'provider_data_missing', cause: 'No providerData', next: 'Add release' },
    ])`,
  ).result as { level: string; code: string; causes: string[] }[];
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0]!.level, 'blocking');
  assert.equal(grouped[0]!.code, 'delivery_mode');
  const subGroup = grouped.find((g) => g.code === 'subscription_not_personal')!;
  assert.equal(subGroup.causes.length, 2);

  // Refused config names reason and never shows "0 agents" or "Verify only"
  const refusedAgents = makeAgentsData({
    report: {
      ...agentsData.report,
      inEffect: {
        branch: 'origin/main',
        commit: 'a'.repeat(40),
        state: 'refused',
        code: 'invalid_document',
        cause: 'Temrax does not accept temrax.config.json.',
        next: 'Correct the file.',
      },
    },
    inEffectConfig: null,
  });
  const refusedText = textOf(
    renderInVm(
      { ...BASE_FACTS, agents: refusedAgents as unknown as PageData['agents'] },
      'drawOverview()',
    ).result,
  );
  assert.match(refusedText, /Refused \(invalid_document\)/u);
  assert.doesNotMatch(refusedText, /0 agents|Verify only/u);
});

test('Smart API Router shows Set/Not set, no budget set (never 0 USD), accurate fallback wording, defers Git lines to the command, and builds valid temrax agents set commands', () => {
  // Subscription-only with maxBudgetUsd: 0 -> MUST say "no budget set", NEVER "0 USD" or "$0.00"
  const r1Agents = makeAgentsData();
  r1Agents.report.inEffect.matrix.limits.maxBudgetUsd = 0;
  r1Agents.report.workingFolder.matrix.limits.maxBudgetUsd = 0;
  r1Agents.inEffectConfig.route = 'subscription-only';
  r1Agents.workingConfig.route = 'subscription-only';
  r1Agents.inEffectConfig.merge = 'default';
  r1Agents.workingConfig.merge = 'default';
  r1Agents.inEffectConfig.collectAfterDelivery = true;
  r1Agents.workingConfig.collectAfterDelivery = true;
  const r1Text = textOf(
    renderInVm({ ...BASE_FACTS, agents: r1Agents as unknown as PageData['agents'] }, 'drawRouter()')
      .result,
  );
  assert.match(r1Text, /no budget set/u);
  assert.doesNotMatch(r1Text, /\b0 USD|\$0\.00/u);
  assert.doesNotMatch(r1Text, /Connected/u);
  // Accurate fallback wording
  assert.match(
    r1Text,
    /for OpenAI and Anthropic also when the provider is unavailable \(not for Google\)/u,
  );
  assert.match(r1Text, /to another model of the same vendor when a model is unavailable/u);
  assert.doesNotMatch(r1Text, /to a replacement when a vendor is unavailable/u);

  // Zero password / text inputs for API keys anywhere in router DOM, and Connect vs Replace matches keySources even when computer.keys is unknown
  const r1WithSources = {
    ...r1Agents,
    report: {
      ...r1Agents.report,
      computer: {
        ...r1Agents.report.computer,
        keys: {
          TEMRAX_ANTHROPIC_API_KEY: 'unknown',
          TEMRAX_OPENAI_API_KEY: 'unknown',
          TEMRAX_GOOGLE_API_KEY: 'unknown',
        },
      },
    },
    keySources: {
      TEMRAX_ANTHROPIC_API_KEY: 'not_set',
      TEMRAX_OPENAI_API_KEY: 'key_file',
      TEMRAX_GOOGLE_API_KEY: 'not_set',
    },
  };
  const routerNodes = renderInVm(
    { ...BASE_FACTS, agents: r1WithSources as unknown as PageData['agents'] },
    'drawRouter()',
  ).result as FakeNode[];
  const wrapper = makeNode('div');
  wrapper.append(...routerNodes.filter(Boolean));
  const keyButtons = findAll(wrapper, (n) => n.tag === 'button').map((b) => textOf(b));
  assert.deepEqual(keyButtons.slice(0, 3), ['Connect', 'Replace', 'Connect']);
  const inputs = findAll(wrapper, (n) => n.tag === 'input');
  for (const inp of inputs) {
    assert.ok(
      inp.attrs.type === 'radio' || inp.attrs.type === 'number',
      `Unexpected input type in Smart API Router: ${inp.attrs.type}`,
    );
  }

  // Command builder covers pay, budget, at-budget, timeout, share, merge, collect-after-delivery, expect
  const built = renderInVm(
    BASE_FACTS,
    `(() => {
      const base = {
        pay: 'subscription',
        budget: 0,
        atBudget: 'stop',
        timeoutMinutes: 30,
        shares: { openai: { operations: [], sides: [], attachments: false } },
        mode: 'single-user',
        merge: 'default',
        collectAfterDelivery: true,
      };
      const draft = {
        pay: 'api',
        budget: 10,
        atBudget: 'warn',
        timeoutMinutes: 45,
        shares: { openai: { operations: ['review'], sides: ['base', 'candidate'], attachments: true } },
        mode: 'single-user',
        merge: 'owner',
        collectAfterDelivery: false,
      };
      const changes = rtChanges(base, draft);
      return { changes, cmd: rtBuildCommand(changes, 'abcdef012345') };
    })()`,
  ).result as { changes: { key: string }[]; cmd: string };
  assert.equal(
    built.cmd,
    'temrax agents set --pay api --budget 10 --at-budget warn --timeout 45 --share "openai:review:base,candidate:attachments" --merge owner --collect-after-delivery off --expect abcdef012345',
  );

  // Not in effect yet defers exact Git lines (including Criterion none when appropriate) to the command itself
  const boxText = renderInVm(
    BASE_FACTS,
    `({
      setup: agDeliveryBox(true).textContent,
      update: agDeliveryBox(false).textContent,
    })`,
  ).result as { setup: string; update: string };
  assert.match(boxText.setup, /Not in effect yet\./u);
  assert.match(boxText.setup, /prints the exact Git lines/u);
  assert.doesNotMatch(boxText.setup, /git commit/u);
  assert.match(boxText.update, /Not in effect yet\./u);
  assert.match(boxText.update, /exact Git lines it prints for this checkout/u);
  assert.doesNotMatch(boxText.update, /git commit/u);
});

async function reviewDisplays(t: test.TestContext, file: object) {
  const project = makeProject(t, file);
  const agents = await agentsModel({ repository: project.folder, git: gitPath() }, project.host);
  const show = (expression: string) =>
    textOf(renderInVm({ ...BASE_FACTS, agents }, expression).result).replace(/\s+/gu, ' ');
  return {
    overview: show('ovInEffectCard(DATA.agents)'),
    terminal: agentsText(agents.report, false),
    table: () => show('agMatrixPanel(DATA.agents)'),
    reviews: () => show('agCrossModelPanel(DATA.agents)'),
  };
}

test('review coverage names a tagged reviewer even without a first review', async (t) => {
  const file = example();
  file.review.required = [];
  file.review.second = { role: 'review', tags: ['security'] };
  const tagged = await reviewDisplays(t, file);
  assert.match(tagged.overview, /Reviews\s*changes tagged security by review/u);
  assert.match(tagged.terminal, /review\s+\S+\s+reviews changes tagged security/u);
  assert.doesNotMatch(tagged.terminal, /No model reviews/u);
  const reviews = tagged.reviews();
  assert.match(reviews, /A second review applies to security\./u);
  assert.doesNotMatch(reviews, /No review is required/u);
  file.review.second.role = 'audit';
  const unassigned = await reviewDisplays(t, file);
  assert.match(unassigned.terminal, /Changes tagged security need a review by audit\./u);
  file.review.second.tags = [];
  const none = await reviewDisplays(t, file);
  assert.match(none.overview, /Reviews\s*off/u);
  assert.match(none.terminal, /No model reviews/u);
  assert.match(none.reviews(), /No review is required\. No risk tags require a second review\./u);
});

test('review coverage combines paths and includes a repository-wide audit', async (t) => {
  const file = example();
  file.router.assignments.push({ ...file.router.assignments[0], role: 'audit' });
  file.review.familyPolicy.push({ role: 'audit', policy: 'other-family' });
  file.review.required = [
    { role: 'review', paths: ['a'] },
    { role: 'audit', paths: 'repository' },
  ];
  const all = await reviewDisplays(t, file);
  assert.match(all.overview, /Reviews\s*every change/u);
  assert.match(all.terminal, /audit\s+\S+\s+reviews every change/u);
  file.review.required[1].paths = ['a', 'b'];
  assert.match((await reviewDisplays(t, file)).overview, /Reviews\s*2 paths/u);
});

test('review coverage shows both duties of a shared QA and review agent', async (t) => {
  const role = 'qa-engineer';
  const template = applyTemplate(
    { ...example(), schemaVersion: 11 },
    {
      setup: 'review-and-qa',
      writers: ['claude', 'gpt'],
      pay: 'subscription',
    },
  );
  const file = {
    ...template,
    review: { ...template.review, required: [{ role, paths: ['a'] }] },
    qa: { required: [{ role, paths: ['b'] }] },
  };
  const shared = await reviewDisplays(t, file);
  assert.match(
    shared.terminal,
    /qa-engineer\s+\S+\s+plans tests for changes under b and reviews changes under a/u,
  );
  assert.match(shared.table(), /qa-engineer\s*QA on b · Review on a/u);
});

test('every command printed by Smart API Router executes cleanly, stale --expect writes nothing, and key values never leak', async (t) => {
  const project = makeProject(t, example());
  const canary = 'CANARY-KEY-VALUE-4711';
  mkdirSync(join(project.home, '.temrax'), { recursive: true });
  writeFileSync(join(project.home, '.temrax', 'keys.env'), `TEMRAX_OPENAI_API_KEY=${canary}\n`);
  const host = {
    ...project.host,
    environment: { ...project.host.environment, TEMRAX_ANTHROPIC_API_KEY: '' },
  };
  const agents = await agentsModel({ repository: project.folder, git: gitPath() }, host);
  const html = renderPage({ ...BASE_FACTS, agents });
  assert.ok(!html.includes(canary), 'API key value must never enter rendered HTML');
  assert.ok(!html.includes('4711'), 'API key substring must never enter rendered HTML');
  assert.equal(agents.keySources?.TEMRAX_OPENAI_API_KEY, 'key_file');
  assert.equal(agents.keySources?.TEMRAX_GOOGLE_API_KEY, 'not_set');

  const fp =
    agents.report.workingFolder.state === 'read' ? agents.report.workingFolder.fingerprint : '';
  assert.ok(fp.length === 12);

  // Build the exact command printed by router.js when changing pay, budget, at-budget, timeout, share, merge and collectAfterDelivery
  const built = renderInVm(
    { ...BASE_FACTS, agents },
    `(() => {
      const base = rtBaseline(DATA.agents);
      const draft = {
        ...base,
        pay: 'api',
        budget: 12.5,
        atBudget: 'warn',
        timeoutMinutes: 45,
        shares: {
          ...base.shares,
          openai: { operations: ['review'], sides: ['base', 'candidate'], attachments: true },
        },
        merge: 'owner',
        collectAfterDelivery: false,
      };
      const changes = rtChanges(base, draft);
      return { cmd: rtBuildCommand(changes, ${JSON.stringify(fp)}) };
    })()`,
  ).result as { cmd: string };

  const tokens = (built.cmd.match(/"[^"]*"|'[^']*'|[^\s]+/gu) ?? []).map((tok) =>
    (tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))
      ? tok.slice(1, -1)
      : tok,
  );
  assert.deepEqual(tokens.slice(0, 3), ['temrax', 'agents', 'set']);
  const firstRun = await project.run(
    'agents',
    'set',
    '--repository',
    project.folder,
    ...tokens.slice(3),
  );
  assert.equal(firstRun.exit, EXIT.passed, firstRun.text);
  assert.ok(!firstRun.text.includes(canary));

  const updatedText = readFileSync(join(project.folder, 'temrax.config.json'), 'utf8');
  const resolved = resolveConfig({ project: updatedText });
  assert.equal(resolved.schemaVersion, 11);
  assert.equal(resolved.router.route, 'api-first');
  assert.equal(resolved.router.maxBudgetUsd, 12.5);
  assert.equal(resolved.router.budgetPolicy, 'warn');
  assert.equal(resolved.router.timeoutMs, 45 * 60_000);
  assert.equal(ownerMerges(resolved), true);
  assert.equal(collectsAfterDelivery(resolved), false);
  const openaiShare = providerDataOf(resolved.security)?.find((s) => s.provider === 'openai');
  assert.equal(openaiShare?.attachments, true);
  // Only temrax.config.json changed in git diff
  const diffFiles = execFileSync(gitPath(), ['-C', project.folder, 'diff', '--name-only'], {
    encoding: 'utf8',
  })
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean);
  assert.deepEqual(diffFiles, ['temrax.config.json']);

  // The exact repeat is read-only. With the same old fingerprint a different amount still refuses.
  const repeat = await project.run(...tokens.slice(1), '--repository', project.folder);
  assert.equal(repeat.exit, EXIT.passed, repeat.text);
  assert.match(repeat.text, /Nothing was written/u);
  assert.ok(!repeat.text.includes(canary));
  assert.equal(readFileSync(join(project.folder, 'temrax.config.json'), 'utf8'), updatedText);
  const staleRun = await project.run(
    'agents',
    'set',
    '--repository',
    project.folder,
    ...tokens.slice(3).map((token) => (token === '12.5' ? '15' : token)),
  );
  assert.equal(staleRun.exit, EXIT.refused);
  assert.match(staleRun.text, /config_changed/u);
  assert.equal(readFileSync(join(project.folder, 'temrax.config.json'), 'utf8'), updatedText);

  // Every `temrax keys set <vendor>` command shown in the API keys drawer runs cleanly (refuses terminal_required in non-TTY without writing)
  for (const vendor of ['anthropic', 'openai', 'google']) {
    const res = await project.run('keys', 'set', vendor, '--repository', project.folder);
    assert.equal(res.exit, EXIT.refused);
    assert.match(res.text, /terminal_required/u);
    assert.ok(!res.text.includes(canary));
  }
});

test('applyGeneration upgrades a compact overview-only page (cost: null) to full Cost, Detail and Performance data in place', () => {
  const outcome = makeOutcome({ id: 'LIVE.1', pullRequest: 42 });
  const fullCost: CostModel = {
    ...makeCostModel([outcome], true),
    matrix: [{ role: 'qa', name: 'qa-engineer' }],
  };
  const compact = overviewSummary(fullCost);
  const initial: PageData = { ...BASE_FACTS, overview: compact, cost: null };
  const full: PageData = {
    ...BASE_FACTS,
    project: { name: 'toy/updated', github: 'toy/updated' },
    overview: compact,
    cost: fullCost,
  };

  const dataEl = makeNode('script');
  dataEl.textContent = JSON.stringify(dataOf(renderPage(initial)));
  const mainEl = makeNode('main');
  const areasEl = makeNode('nav');
  const projectEl = makeNode('span');
  const themeEl = makeNode('button');
  const rootEl = { dataset: { theme: 'dark' } };
  const fakeDocument = {
    title: '',
    documentElement: rootEl,
    getElementById: (id: string) =>
      ({
        data: dataEl,
        main: mainEl,
        areas: areasEl,
        project: projectEl,
        theme: themeEl,
      })[id] ?? null,
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
  };
  const scripts = [
    'parts.js',
    'figures.js',
    'outcomes.js',
    'detail.js',
    'overview.js',
    'cost.js',
    'performance.js',
    'agents.js',
    'router.js',
    'page.js',
  ]
    .map(readPage)
    .join('\n');

  const ctx = {
    document: fakeDocument,
    location: { hash: '#/overview' },
    history: { replaceState() {} },
    addEventListener() {},
    scrollTo() {},
    getSelection: () => ({ isCollapsed: true, selectAllChildren() {} }),
    CSS: { escape: (v: string) => v },
    Intl,
    Date,
    Math,
    Object,
    Array,
    Set,
    Map,
    JSON,
    String,
    Number,
    BigInt,
    URLSearchParams,
    __full: dataOf(renderPage(full)),
  };
  const state = runInNewContext(
    `${scripts};
    const beforeCost = COST;
    const beforeMatrixLen = MATRIX.length;
    const beforeEarlier = RESULTS.earlier[2];
    const beforeOverview = main.textContent;
    DATA.outcomeCount = 1;
    location.hash = '#/cost';
    show();
    const whileLoading = main.textContent;
    applyGeneration(__full);
    ({
      beforeCost,
      beforeMatrixLen,
      beforeEarlier,
      beforeOverview,
      whileLoading,
      earlierGroup: reviewHeading('earlier tests', 2).head,
      earlierWithReview: reviewHeading('earlier tests + review', 2).head,
      afterOutcomes: COST?.outcomes?.length ?? 0,
      afterMatrixLen: MATRIX.length,
      afterEarlier: RESULTS.earlier[2],
      afterProject: document.getElementById('project').textContent,
      afterCostText: main.textContent,
    })`,
    ctx,
  ) as {
    beforeCost: unknown;
    beforeMatrixLen: number;
    beforeEarlier: string;
    beforeOverview: string;
    whileLoading: string;
    earlierGroup: string;
    earlierWithReview: string;
    afterOutcomes: number;
    afterMatrixLen: number;
    afterEarlier: string;
    afterProject: string;
    afterCostText: string;
  };

  assert.equal(state.beforeCost, null);
  assert.equal(state.beforeMatrixLen, 0);
  assert.equal(state.beforeEarlier, 'Checks passed');
  assert.match(state.beforeOverview, /1 of 1 landed/u);
  assert.doesNotMatch(state.whileLoading, /No verified outcome yet/u);
  assert.match(state.whileLoading, /1 recorded outcome/u);
  assert.equal(state.earlierGroup, 'Before 1.6.0 · checks passed by tests');
  assert.equal(state.earlierWithReview, 'Before 1.6.0 · checks passed by tests and review');
  assert.equal(state.afterOutcomes, 1);
  assert.equal(state.afterMatrixLen, 1);
  assert.equal(state.afterEarlier, 'Checks passed (before 1.6.0)');
  assert.equal(state.afterProject, 'toy/updated');
  assert.match(state.afterCostText, /#42/u);
});

test('Smart API Router holds its original --expect fingerprint and warns when the working file changes on disk', () => {
  const initialAgents = makeAgentsData();
  const refreshedAgents = makeAgentsData({
    report: {
      ...initialAgents.report,
      workingFolder: {
        ...initialAgents.report.workingFolder,
        fingerprint: 'fedcba987654',
      },
    },
  });
  const state = renderInVm(
    { ...BASE_FACTS, agents: initialAgents as unknown as PageData['agents'] },
    `(() => {
      rtSetField(DATA.agents, 'merge', 'default');
      const beforeDraftFp = RT_STATE.draftFingerprint;
      const beforePanel = rtPendingPanel(
        DATA.agents,
        rtBaseline(DATA.agents),
        rtCurrent(DATA.agents),
        rtChanges(rtBaseline(DATA.agents), rtCurrent(DATA.agents)),
      );
      const refreshed = ${JSON.stringify(refreshedAgents)};
      const afterPanel = rtPendingPanel(
        refreshed,
        rtBaseline(refreshed),
        rtCurrent(refreshed),
        rtChanges(rtBaseline(refreshed), rtCurrent(refreshed)),
      );
      return {
        beforeDraftFp,
        afterDraftFp: RT_STATE.draftFingerprint,
        beforeText: beforePanel.textContent,
        afterText: afterPanel.textContent,
      };
    })()`,
  ).result as {
    beforeDraftFp: string | null;
    afterDraftFp: string | null;
    beforeText: string;
    afterText: string;
  };

  assert.equal(state.beforeDraftFp, '111111111111');
  assert.equal(state.afterDraftFp, '111111111111');
  assert.match(state.beforeText, /--expect 111111111111/u);
  assert.doesNotMatch(state.beforeText, /changed while you were editing/u);
  assert.match(state.afterText, /--expect 111111111111/u);
  assert.doesNotMatch(state.afterText, /--expect fedcba987654/u);
  assert.match(
    state.afterText,
    /temrax\.config\.json changed while you were editing\. Your changes are still here\. Check the latest settings before applying them\./u,
  );
});

test('Agents in the Matrix explains how to add client agents only when every configured agent runs via the Smart API Router', () => {
  const baseAgents = makeAgentsData();
  const routerRows = [
    {
      agent: 'qa-engineer',
      set: {
        temrax: {
          callerModel: false,
          profiles: [
            {
              id: 'claude-qa',
              provider: 'anthropic',
              family: 'claude',
              model: 'claude-fable-5-2',
              effort: 'high',
            },
          ],
        },
      },
    },
  ];
  const routerOnly = {
    ...baseAgents,
    report: {
      ...baseAgents.report,
      inEffect: {
        ...baseAgents.report.inEffect,
        matrix: { ...baseAgents.report.inEffect.matrix, matrix: routerRows },
      },
      workingFolder: {
        ...baseAgents.report.workingFolder,
        matrix: { ...baseAgents.report.workingFolder.matrix, matrix: routerRows },
      },
    },
  };
  const routerOnlyText = textOf(
    renderInVm(
      { ...BASE_FACTS, agents: routerOnly as unknown as PageData['agents'] },
      'drawAgents()',
    ).result,
  );
  assert.match(routerOnlyText, /configures only Smart API Router agents so far/u);
  assert.match(routerOnlyText, /temrax agents set --agent <name> --client <client>/u);

  const withClient = {
    ...baseAgents,
    report: {
      ...baseAgents.report,
      workingFolder: {
        ...baseAgents.report.workingFolder,
        matrix: {
          ...baseAgents.report.workingFolder.matrix,
          matrix: baseAgents.report.inEffect.matrix.matrix,
        },
      },
    },
  };
  const withClientText = textOf(
    renderInVm(
      { ...BASE_FACTS, agents: withClient as unknown as PageData['agents'] },
      'drawAgents()',
    ).result,
  );
  assert.doesNotMatch(withClientText, /configures only Smart API Router agents so far/u);
});

test('Overview and Smart API Router warn on missing API keys only when a project job needs the key', () => {
  const keyNames = {
    anthropic: 'TEMRAX_ANTHROPIC_API_KEY',
    openai: 'TEMRAX_OPENAI_API_KEY',
    google: 'TEMRAX_GOOGLE_API_KEY',
  } as const;
  const vendorLabels = {
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    google: 'Google',
  } as const;

  const inspectKeys = (agentsData: Record<string, unknown>) => {
    const out: Record<
      string,
      { overview: { warn: boolean; text: string }; router: { warn: boolean; text: string } }
    > = {};
    for (const [view, expr] of [
      ['overview', 'ovConnectionsPanel(DATA.agents)'],
      ['router', 'rtKeysPanel(DATA.agents)'],
    ] as const) {
      const node = renderInVm(
        { ...BASE_FACTS, agents: agentsData as unknown as PageData['agents'] },
        expr,
      ).result as FakeNode;
      for (const tr of findAll(node, (n) => n.tag === 'tr')) {
        const th = tr.children.find((c) => typeof c !== 'string' && c.tag === 'th') as
          FakeNode | undefined;
        if (!th) continue;
        const label = textOf(th);
        const provider = (Object.entries(vendorLabels).find(([, v]) => v === label)?.[0] ??
          null) as keyof typeof keyNames | null;
        if (!provider) continue;
        const statusCell = findAll(
          tr,
          (n) =>
            n.tag === 'td' &&
            (n.attrs['data-label'] === 'API key' || n.attrs['data-label'] === 'Status'),
        )[0]!;
        const hasWarn =
          findAll(
            statusCell,
            (n) => typeof n.attrs.class === 'string' && n.attrs.class.includes('tx-warn'),
          ).length > 0;
        out[provider] ??= {
          overview: { warn: false, text: '' },
          router: { warn: false, text: '' },
        };
        out[provider][view] = { warn: hasWarn, text: textOf(statusCell) };
      }
    }
    return out;
  };

  // Case 1: subscription-only with working subscriptions -> neutral "Not set, not needed" with zero warnings for all 3 vendors
  const baseSub = makeAgentsData();
  const subOnly = {
    ...baseSub,
    inEffectConfig: { ...baseSub.inEffectConfig, route: 'subscription-only' },
    workingConfig: { ...baseSub.workingConfig, route: 'subscription-only' },
    report: {
      ...baseSub.report,
      computer: {
        ...baseSub.report.computer,
        clients: { claude: true, codex: true, agy: true },
        subscriptions: ['anthropic', 'openai', 'google'],
        keys: {
          TEMRAX_ANTHROPIC_API_KEY: 'not_set',
          TEMRAX_OPENAI_API_KEY: 'not_set',
          TEMRAX_GOOGLE_API_KEY: 'not_set',
        },
      },
      workingFolder: {
        ...baseSub.report.workingFolder,
        matrix: {
          ...baseSub.report.workingFolder.matrix,
          agents: (['anthropic', 'openai', 'google'] as const).map((provider) => ({
            id: `${provider}-review`,
            provider,
            family: provider === 'anthropic' ? 'claude' : provider === 'openai' ? 'gpt' : 'gemini',
            model: 'example-model',
            effort: 'high',
            agent: 'review',
            duty: 'review',
            writtenBy: null,
            place: 1,
            required: 'repository',
            risks: [],
            access: {
              payments: ['subscription'],
              keyName: null,
              ready: true,
              check: null,
              code: null,
            },
            priced: true,
            effortAccepted: true,
            refusal: null,
          })),
        },
      },
    },
  };
  const subStatus = inspectKeys(subOnly);
  for (const provider of ['anthropic', 'openai', 'google'] as const) {
    assert.deepEqual(subStatus[provider]!.overview, { warn: false, text: 'Not set, not needed' });
    assert.deepEqual(subStatus[provider]!.router, { warn: false, text: 'Not set, not needed' });
  }

  // Case 2: api-first or no subscription way -> ONLY the vendor whose job needs a key gets yellow "! Not set"
  for (const target of ['anthropic', 'openai', 'google'] as const) {
    for (const mode of ['api-first', 'no-sub'] as const) {
      const base = makeAgentsData();
      const route = mode === 'api-first' ? 'api-first' : 'subscription-only';
      const data = {
        ...base,
        inEffectConfig: { ...base.inEffectConfig, route },
        workingConfig: { ...base.workingConfig, route },
        report: {
          ...base.report,
          computer: {
            ...base.report.computer,
            keys: {
              TEMRAX_ANTHROPIC_API_KEY: 'not_set',
              TEMRAX_OPENAI_API_KEY: 'not_set',
              TEMRAX_GOOGLE_API_KEY: 'not_set',
            },
          },
          workingFolder: {
            ...base.report.workingFolder,
            matrix: {
              ...base.report.workingFolder.matrix,
              agents: [
                {
                  id: `${target}-review`,
                  provider: target,
                  family:
                    target === 'anthropic' ? 'claude' : target === 'openai' ? 'gpt' : 'gemini',
                  model: 'example-model',
                  effort: 'high',
                  agent: 'review',
                  duty: 'review',
                  writtenBy: null,
                  place: 1,
                  required: 'repository',
                  risks: [],
                  access:
                    mode === 'api-first'
                      ? {
                          payments: ['api', 'subscription'],
                          keyName: keyNames[target],
                          ready: false,
                          check: null,
                          code: 'key_missing',
                        }
                      : {
                          payments: ['subscription'],
                          keyName: null,
                          ready: false,
                          check: null,
                          code: 'subscription_not_personal',
                        },
                  priced: true,
                  effortAccepted: true,
                  refusal: null,
                },
              ],
            },
          },
        },
      };
      const status = inspectKeys(data);
      for (const provider of ['anthropic', 'openai', 'google'] as const) {
        const expected =
          provider === target
            ? { warn: true, text: '!Not set' }
            : { warn: false, text: 'Not set, not needed' };
        assert.deepEqual(
          status[provider]!.overview,
          expected,
          `${target} ${mode} overview ${provider}`,
        );
        assert.deepEqual(
          status[provider]!.router,
          expected,
          `${target} ${mode} router ${provider}`,
        );
      }
    }
  }
});

test('Agents and Overview state when working-folder changes count using the default branch name and stay quiet without differences', () => {
  const baseDiff = makeAgentsData();
  const differing = {
    ...baseDiff,
    report: {
      ...baseDiff.report,
      inEffect: { ...baseDiff.report.inEffect, branch: 'origin/trunk' },
      workingFolder: {
        ...baseDiff.report.workingFolder,
        differs: true,
        agentsDiffer: true,
        matrix: {
          ...baseDiff.report.workingFolder.matrix,
          matrix: baseDiff.report.inEffect.matrix.matrix,
        },
      },
    },
  };

  const agentsDiffText = textOf(
    renderInVm(
      { ...BASE_FACTS, agents: differing as unknown as PageData['agents'] },
      'drawAgents()',
    ).result,
  );
  assert.match(
    agentsDiffText,
    /Highlighted cells are only in your working folder\. They count once they are on origin\/trunk\./u,
  );
  const overviewDiffText = textOf(
    renderInVm(
      { ...BASE_FACTS, agents: differing as unknown as PageData['agents'] },
      'ovInEffectCard(DATA.agents)',
    ).result,
  );
  assert.match(
    overviewDiffText,
    /Your agents differ from origin\/trunk\. Land temrax\.config\.json to make them count\./u,
  );

  // Without a difference both sentences stay away
  const baseMatch = makeAgentsData();
  const matching = {
    ...baseMatch,
    report: {
      ...baseMatch.report,
      inEffect: { ...baseMatch.report.inEffect, branch: 'origin/trunk' },
      workingFolder: {
        ...baseMatch.report.workingFolder,
        differs: false,
        agentsDiffer: false,
        matrix: {
          ...baseMatch.report.workingFolder.matrix,
          matrix: baseMatch.report.inEffect.matrix.matrix,
        },
      },
    },
  };
  const agentsSameText = textOf(
    renderInVm({ ...BASE_FACTS, agents: matching as unknown as PageData['agents'] }, 'drawAgents()')
      .result,
  );
  assert.doesNotMatch(agentsSameText, /only in your working folder/u);
  const overviewSameText = textOf(
    renderInVm(
      { ...BASE_FACTS, agents: matching as unknown as PageData['agents'] },
      'ovInEffectCard(DATA.agents)',
    ).result,
  );
  assert.doesNotMatch(overviewSameText, /Land temrax\.config\.json to make them count/u);
});

test('detail.js identifier copy announces fallback selection on clipboard refusal and page.css wraps narrow header code', async () => {
  const fullId = 'abcdef0123456789abcdef0123456789abcdef01';
  const css = readPage('page.css');
  assert.match(css, /\.tx \.ui-head code,\s*[\r\n]+\s*\.tx \.ui-ag-stacked td > code/u);

  const dataEl = makeNode('script');
  dataEl.textContent = JSON.stringify(dataOf(renderPage(BASE_FACTS)));
  const fakeDocument = {
    getElementById: (id: string) => (id === 'data' ? dataEl : makeNode('div')),
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
  };
  let selectedText = '';
  const scripts = ['parts.js', 'figures.js', 'outcomes.js', 'detail.js'].map(readPage).join('\n');
  const node = runInNewContext(`${scripts}\nidentifier(${JSON.stringify(fullId)}, 'the commit')`, {
    document: fakeDocument,
    navigator: { clipboard: { writeText: () => Promise.reject(new Error('denied')) } },
    getSelection: () => ({
      selectAllChildren: (el: FakeNode) => {
        selectedText = el.textContent;
      },
    }),
    Intl,
    Date,
    Math,
    Object,
    Array,
    Set,
    Map,
    JSON,
    String,
    Number,
    BigInt,
    URLSearchParams,
  }) as FakeNode;
  const button = findAll(node, (n) => n.tag === 'button')[0]!;
  const click = button.listeners.click?.[0] as unknown as () => Promise<void>;
  await click();
  assert.equal(selectedText, fullId);
  const status = findAll(node, (n) => n.attrs.role === 'status')[0]!;
  assert.equal(status.textContent, 'Selected. Use the copy shortcut.');
});

test('Overview figures panel includes a working next step when the journal is unreadable', () => {
  const unreadable = renderInVm(
    {
      ...BASE_FACTS,
      journal: {
        state: 'unreadable',
        code: 'journal_corrupt',
        message: 'Segment 000001 is truncated.',
        lastCollection: null,
      },
      overview: null,
      cost: null,
    },
    'ovFiguresPanel()',
  ).result;
  const text = textOf(unreadable);
  assert.match(text, /Unavailable/u);
  assert.match(text, /journal_corrupt/u);
  assert.match(text, /Run temrax observe to check the journal, then refresh with temrax ui\./u);
});

test('accessibility: aria-hidden emits "true", all five new tables carry aria-labelledby, and cell editor moves and restores focus', async (t) => {
  const project = makeProject(t, example());
  const realAgents = await agentsModel(
    { repository: project.folder, git: gitPath() },
    project.host,
  );
  const withAgents: PageData = {
    ...BASE_FACTS,
    agents: realAgents,
  };

  // H1: boolean ARIA attributes emit "true", while HTML boolean attributes still emit "".
  const h1Check = renderInVm(
    withAgents,
    `({
      aria: h('span', { 'aria-hidden': true }, '!').attrs,
      disabled: h('button', { disabled: true }, 'x').attrs,
      overview: drawOverview(),
      agents: drawAgents(),
      router: drawRouter(),
    })`,
  ).result as {
    aria: Record<string, string>;
    disabled: Record<string, string>;
    overview: FakeNode[];
    agents: FakeNode[];
    router: FakeNode[];
  };
  assert.equal(h1Check.aria['aria-hidden'], 'true');
  assert.equal(h1Check.disabled.disabled, '');
  const allTrees = [...h1Check.overview, ...h1Check.agents, ...h1Check.router]
    .flat(Infinity)
    .filter((n): n is FakeNode => Boolean(n) && typeof n === 'object');
  const ariaHiddenNodes = allTrees.flatMap((root) =>
    findAll(root, (n) => Object.hasOwn(n.attrs, 'aria-hidden')),
  );
  assert.ok(ariaHiddenNodes.length > 0);
  for (const node of ariaHiddenNodes) {
    assert.equal(node.attrs['aria-hidden'], 'true');
  }

  // H3: all five new tables carry aria-labelledby pointing to their section heading ID.
  const expectedTables: readonly [FakeNode[], string][] = [
    [h1Check.overview.flat(Infinity).filter(Boolean), 'ov-conn-title'],
    [h1Check.agents.flat(Infinity).filter(Boolean), 'ag-matrix-title'],
    [h1Check.agents.flat(Infinity).filter(Boolean), 'ag-cross-title'],
    [h1Check.router.flat(Infinity).filter(Boolean), 'rt-keys-title'],
    [h1Check.router.flat(Infinity).filter(Boolean), 'rt-shares-title'],
  ];
  for (const [nodes, headingId] of expectedTables) {
    const headings = nodes.flatMap((root) => findAll(root, (n) => n.attrs.id === headingId));
    assert.equal(headings.length, 1, `missing heading #${headingId}`);
    const tables = nodes.flatMap((root) =>
      findAll(root, (n) => n.tag === 'table' && n.attrs['aria-labelledby'] === headingId),
    );
    assert.equal(tables.length, 1, `missing table aria-labelledby=${headingId}`);
  }

  // H2: cell editor focuses its first field on open and restores focus on Cancel, Keep change, and Undo.
  const h2Base = makeAgentsData();
  const h2Data: PageData = {
    ...BASE_FACTS,
    agents: {
      ...h2Base,
      report: {
        ...h2Base.report,
        workingFolder: {
          ...h2Base.report.workingFolder,
          matrix: {
            ...h2Base.report.workingFolder.matrix,
            matrix: h2Base.report.inEffect.matrix.matrix,
          },
        },
      },
    } as unknown as PageData['agents'],
  };
  const json = dataOf(renderPage(h2Data));
  const dataEl = makeNode('script');
  dataEl.textContent = JSON.stringify(json);
  let renderedMain: FakeNode = makeNode('main');
  const focusState: { current: FakeNode | null } = { current: null };
  const attachFocus = (node: FakeNode) => {
    (node as FakeNode & { focus: () => void; getAttribute: (k: string) => string | null }).focus =
      () => {
        focusState.current = node;
      };
    (node as FakeNode & { getAttribute: (k: string) => string | null }).getAttribute = (
      k: string,
    ) => node.attrs[k] ?? null;
    return node;
  };
  const fakeDocument = {
    getElementById: (id: string) => (id === 'data' ? dataEl : makeNode('div')),
    createElement: (tag: string) => attachFocus(makeNode(tag)),
    createElementNS: (_ns: string, tag: string) => attachFocus(makeNode(tag)),
    querySelector: (selector: string) => {
      const editor = findAll(renderedMain, (n) => n.attrs['aria-label'] === 'Edit agent cell')[0];
      if (!editor) return null;
      if (selector.includes('input') || selector.includes('select')) {
        return findAll(editor, (n) => n.tag === 'input' || n.tag === 'select')[0] ?? null;
      }
      if (selector.includes('button')) {
        return findAll(editor, (n) => n.tag === 'button')[0] ?? null;
      }
      return null;
    },
    querySelectorAll: (selector: string) => {
      if (selector === '[data-keep]') {
        return findAll(renderedMain, (n) => Object.hasOwn(n.attrs, 'data-keep'));
      }
      return [];
    },
  };
  const scripts = ['parts.js', 'figures.js', 'outcomes.js', 'detail.js', 'overview.js', 'agents.js']
    .map(readPage)
    .join('\n');
  const ctx = {
    document: fakeDocument,
    __setMain: (nodes: FakeNode[]) => {
      renderedMain = makeNode('main');
      renderedMain.append(...nodes.filter(Boolean));
    },
    Intl,
    Date,
    Math,
    Object,
    Array,
    Set,
    Map,
    JSON,
    String,
    Number,
    BigInt,
    URLSearchParams,
  };
  runInNewContext(
    `${scripts}\nfunction show() { __setMain(drawAgents().flat(Infinity)); }\nshow();`,
    ctx,
  );
  const editToggle = findAll(renderedMain, (n) => n.attrs['data-keep'] === 'ag-edit-toggle')[0]!;
  editToggle.listeners.click?.[0]?.({});
  assert.equal(focusState.current?.attrs['data-keep'], 'ag-edit-toggle');

  const cellBtn = findAll(renderedMain, (n) =>
    (n.attrs['data-keep'] ?? '').startsWith('ag-cell:'),
  )[0]!;
  const cellKey = cellBtn.attrs['data-keep']!;
  cellBtn.listeners.click?.[0]?.({});
  assert.ok(
    focusState.current &&
      (focusState.current.tag === 'input' || focusState.current.tag === 'select'),
  );

  const cancelBtn = findAll(
    renderedMain,
    (n) => n.tag === 'button' && n.textContent === 'Cancel',
  )[0]!;
  cancelBtn.listeners.click?.[0]?.({});
  assert.equal(focusState.current?.attrs['data-keep'], cellKey);

  // Re-open, change selection, keep change, then undo — focus returns to cell button, then edit toggle.
  const cellBtnAgain = findAll(renderedMain, (n) => n.attrs['data-keep'] === cellKey)[0]!;
  cellBtnAgain.listeners.click?.[0]?.({});
  const removeBtn = findAll(
    renderedMain,
    (n) => n.tag === 'button' && n.textContent === 'Remove from this column',
  )[0];
  if (removeBtn) {
    removeBtn.listeners.click?.[0]?.({});
    assert.ok(
      focusState.current?.attrs['data-keep'] === cellKey ||
        focusState.current?.attrs['data-keep'] === 'ag-edit-toggle',
    );
    const undoBtn = findAll(
      renderedMain,
      (n) => n.tag === 'button' && n.textContent === 'Undo',
    )[0]!;
    undoBtn.listeners.click?.[0]?.({});
    assert.equal(focusState.current?.attrs['data-keep'], 'ag-edit-toggle');
  } else {
    const keepBtn = findAll(
      renderedMain,
      (n) => n.tag === 'button' && n.textContent === 'Keep change',
    )[0]!;
    keepBtn.listeners.click?.[0]?.({});
    assert.equal(focusState.current?.attrs['data-keep'], cellKey);
  }
});

test('UTC labels appear on setup dates, pre-setup detail note, and performance change names', () => {
  const withSetup: PageData = {
    ...BASE_FACTS,
    cost: {
      ...BASE_FACTS.cost!,
      setup: {
        setUpAt: '2026-12-29T23:30:00.000Z',
        since: '2026-12-28T23:30:00.000Z',
      },
    },
  };
  const setupText = textOf(renderInVm(withSetup, 'setupDay()').result);
  assert.equal(
    setupText,
    'Temrax was set up on 2026-12-29 UTC. Sessions last used before 2026-12-28 23:30 UTC are not read.',
  );

  const json = dataOf(renderPage(withSetup));
  const dataEl = makeNode('script');
  dataEl.textContent = JSON.stringify(json);
  const fakeDocument = {
    getElementById: (id: string) => (id === 'data' ? dataEl : makeNode('div')),
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
  };
  const scripts = [
    'parts.js',
    'figures.js',
    'outcomes.js',
    'detail.js',
    'cost.js',
    'performance.js',
  ]
    .map(readPage)
    .join('\n');
  const perfNames = runInNewContext(
    `${scripts}\n({
      mark: changeName({ at: '2026-12-30T02:27:00.000Z', mark: 'release', groups: [] }),
      group: changeName({ at: '2026-12-30T02:27:00.000Z', mark: null, groups: ['rules'] }),
      detailSource: readDetailCheck,
    })`,
    {
      document: fakeDocument,
      readDetailCheck: readPage('detail.js'),
      Intl,
      Date,
      Math,
      Object,
      Array,
      Set,
      Map,
      JSON,
      String,
      Number,
      BigInt,
      URLSearchParams,
    },
  ) as { mark: string; group: string; detailSource: string };
  assert.equal(perfNames.mark, '2026-12-30 02:27 UTC · mark release');
  assert.equal(perfNames.group, '2026-12-30 02:27 UTC · agent rules');
  assert.match(
    perfNames.detailSource,
    /What ended before \$\{utc\(COST\.setup\.since\)\} UTC is not part of its cost\./u,
  );
});

for (const [route, budget, blocked] of [
  [null, null, false],
  [null, 0, false],
  ['api-first', null, false],
  ['api-first', 10, false],
  ['api-first', 0, true],
  ['subscription-only', 0, false],
] as const) {
  test(`Agents setup never chooses payment for ${route ?? 'a new project'} at ${budget ?? 'no budget'}`, async (t) => {
    const project = makeProject(t, {
      ...verifyOnly,
      schemaVersion: route === null && budget === null ? 7 : 10,
      router:
        route === null && budget === null
          ? undefined
          : { route: route ?? undefined, maxBudgetUsd: budget ?? undefined },
    });
    const agents = await agentsModel({ repository: project.folder, git: gitPath() }, project.host);
    const working = agents.report.workingFolder;
    assert.equal(working.state, 'read');
    const { fingerprint } = working;
    const { result } = renderInVm(
      { ...BASE_FACTS, agents },
      `(() => {
        const data=DATA.agents;
        const panel=(setup)=>{
          agInitSetup(data).setup=setup;
          return agEmptyPanel(data).textContent;
        };
        const image=agOptionalAgents({optional:[{agent:'image-checker',model:'gpt-example:high',description:'Check pictures'}]},data.report.workingFolder.fingerprint,{...data,modelLists:{}});
        AG_STATE.staged.set('helper@@codex',{agent:'helper',starter:'codex',callerModel:true,models:[]});
        return {
          verify:panel('verify'),review:panel('review'),qa:panel('review-and-qa'),
          image:image.filter(Boolean).map(n=>n.textContent).join(' '),
          edit:agPendingPanel(data,data.report.workingFolder.matrix).textContent,
        };
      })()`,
    );
    const { verify, review, qa, image, edit } = result as Record<
      'verify' | 'review' | 'qa' | 'image' | 'edit',
      string
    >;
    assert.ok(verify.includes('temrax agents apply --setup verify --expect ' + fingerprint));
    if (!route && budget === null) {
      assert.match(qa, /schemaVersion 8/u);
      assert.match(edit, /schemaVersion 10/u);
      for (const [writers, reviewer, planner] of [
        [['claude'], 'OpenAI', 'base'],
        [['antigravity'], 'OpenAI', 'base'],
        [['codex'], 'Anthropic', 'base and candidate'],
      ] as const) {
        const panel = String(
          renderInVm(
            { ...BASE_FACTS, agents },
            `(() => {
          const choice=agInitSetup(DATA.agents);
          choice.setup='review-and-qa';
          choice.writers=${JSON.stringify(writers)};
          return agEmptyPanel(DATA.agents).textContent;
        })()`,
          ).result,
        );
        assert.ok(panel.includes(reviewer + ' may receive project data for review'));
        assert.ok(panel.includes('QA (' + planner + ', without attachments)'));
        if (reviewer === 'Anthropic') assert.doesNotMatch(panel, /OpenAI may receive/u);
        else assert.doesNotMatch(panel, /Anthropic may receive project data for review/u);
      }
      const command =
        /temrax agents apply --setup review-and-qa --writers "claude,codex" --expect [a-f0-9]{12}/u.exec(
          qa,
        )![0];
      const args = command.replaceAll('"', '').split(' ').slice(1);
      const result = await project.run(...args, '--repository', project.folder);
      assert.equal(result.exit, EXIT.passed, result.text);
      const saved = JSON.parse(readFileSync(join(project.folder, 'temrax.config.json'), 'utf8'));
      assert.equal(saved.router.route, 'subscription-only');
      assert.equal(saved.router.maxBudgetUsd, undefined);
      assert.equal(saved.review.rounds, 4);
      assert.equal(saved.schemaVersion, 8);
      assert.deepEqual(saved.security.providerData, [
        {
          provider: 'openai',
          operations: ['review'],
          sides: ['base', 'candidate'],
          attachments: false,
        },
        {
          provider: 'anthropic',
          operations: ['review', 'qa'],
          sides: ['base', 'candidate'],
          attachments: false,
        },
      ]);
    }
    assert.match(image, /temrax agents set --image /u);
    assert.match(edit, /temrax agents set --agent helper --client codex --models caller/u);
    assert.doesNotMatch([verify, image, edit, review, qa].join(' '), /--pay/u);
    for (const [panel, setup] of [
      [review, 'review'],
      [qa, 'review-and-qa'],
    ] as const) {
      if (blocked) {
        assert.doesNotMatch(panel, /temrax agents apply/u);
        assert.match(panel, /0 USD/u);
      } else {
        assert.match(panel, /OpenAI.*review.*base and candidate.*without attachments/u);
        assert.match(panel, /Anthropic.*review.*base and candidate.*without attachments/u);
        assert.match(panel, /4 rounds/u);
        assert.match(panel, /technical entries/u);
        if (setup === 'review-and-qa') assert.match(panel, /Anthropic.*QA/u);
        if (route === 'api-first' && budget === null) assert.match(panel, /10 USD/u);
        if (!route) assert.match(panel, /subscriptions only/iu);
        assert.ok(
          panel.includes(
            'temrax agents apply --setup ' +
              setup +
              ' --writers "claude,codex" --expect ' +
              fingerprint,
          ),
          panel,
        );
      }
    }
  });
}

for (const narrowed of [false, true]) {
  test(`review edits leave a ${narrowed ? 'narrowed' : 'withdrawn'} grant alone on the page and in the file`, async (t) => {
    const project = makeProject(t, verifyOnly);
    const setup = await project.run(
      'agents',
      'apply',
      '--setup',
      'review',
      '--writers',
      'claude',
      '--repository',
      project.folder,
    );
    assert.equal(setup.exit, EXIT.passed, setup.text);
    const config = () =>
      JSON.parse(readFileSync(join(project.folder, 'temrax.config.json'), 'utf8'));
    const file = config();
    const untouched = narrowed
      ? [{ provider: 'openai', operations: ['review'], sides: ['candidate'], attachments: false }]
      : [];
    file.security.providerData = untouched;
    project.write(file);
    const agents = await agentsModel({ repository: project.folder, git: gitPath() }, project.host);
    const panel = String(
      renderInVm(
        { ...BASE_FACTS, agents },
        `(() => {
      AG_STATE.edit = true;
      const vendor = provider => ({provider, token: provider, label: provider, model: null});
      AG_STATE.reviewEdits.set('google', {author: vendor('google'), by: vendor('anthropic')});
      return agReviewEditor(DATA.agents, 'vendor', DATA.agents.report.workingFolder.matrix).textContent;
    })()`,
      ).result,
    );
    assert.match(
      panel,
      /Anthropic may receive project data for review \(base and candidate, without attachments\)/u,
    );
    assert.doesNotMatch(panel, /OpenAI may receive/u);
    const command =
      /temrax agents review --written-by google --by anthropic --expect [a-f0-9]{12}/u.exec(
        panel,
      )?.[0];
    assert.ok(command, panel);
    const result = await project.run(
      ...command.split(' ').slice(1),
      '--repository',
      project.folder,
    );
    assert.equal(result.exit, EXIT.passed, result.text);
    assert.deepEqual(config().security.providerData, [
      ...untouched,
      {
        provider: 'anthropic',
        operations: ['review'],
        sides: ['base', 'candidate'],
        attachments: false,
      },
    ]);
  });

  test(`an unassigned QA role shows the actual permission with ${narrowed ? 'review access' : 'no access'}`, async (t) => {
    const sides = narrowed ? ['base', 'candidate'] : ['base'];
    const project = makeProject(t, {
      ...verifyOnly,
      schemaVersion: 10,
      qa: { required: [{ role: 'qa-engineer', paths: 'repository' }] },
      security: {
        providerData: narrowed
          ? [{ provider: 'anthropic', operations: ['review'], sides, attachments: false }]
          : [],
      },
    });
    const agents = await agentsModel({ repository: project.folder, git: gitPath() }, project.host);
    const panel = String(
      renderInVm(
        { ...BASE_FACTS, agents },
        `(() => {
      AG_STATE.staged.set('qa-engineer@@temrax', {agent:'qa-engineer', starter:'temrax', remove:false,
        models:[{provider:'anthropic',model:'claude-opus-5-6',effort:'high'}]});
      return agPendingPanel(DATA.agents, DATA.agents.report.workingFolder.matrix).textContent;
    })()`,
      ).result,
    );
    const command =
      /temrax agents set --agent qa-engineer --models claude-opus-5-6:high --expect [a-f0-9]{12}/u.exec(
        panel,
      )?.[0];
    assert.ok(command, panel);
    const result = await project.run(
      ...command.split(' ').slice(1),
      '--repository',
      project.folder,
    );
    assert.equal(result.exit, EXIT.passed, result.text);
    const saved = JSON.parse(readFileSync(join(project.folder, 'temrax.config.json'), 'utf8'));
    assert.deepEqual(saved.security.providerData, [
      {
        provider: 'anthropic',
        operations: narrowed ? ['review', 'qa'] : ['qa'],
        sides,
        attachments: false,
      },
    ]);
    assert.ok(
      panel.includes(
        'Anthropic may receive project data for qa (' +
          sides.join(' and ') +
          ', without attachments).',
      ),
      panel,
    );
    assert.doesNotMatch(panel, /may receive project data for review/u);
  });
}

test('review lists show both the API budget and each new permission before copying', () => {
  for (const mode of ['agent', 'vendor']) {
    for (const budget of [null, 0, 5]) {
      const { result } = renderInVm(
        { ...BASE_FACTS, agents: makeAgentsData() as unknown as PageData['agents'] },
        `(() => {
          const data=DATA.agents;
          const matrix=data.report.workingFolder.matrix;
          data.workingConfig.schemaVersion=7;
          data.workingConfig.budgetInFile=${budget !== null};
          matrix.limits.maxBudgetUsd=${budget ?? 0};
          AG_STATE.edit=true;
          const vendor=provider=>({provider,token:provider,label:provider,model:null});
          AG_STATE.reviewEdits.set('anthropic',{author:vendor('anthropic'),by:vendor('openai'),second:vendor('google')});
          return agReviewEditor(data,'${mode}',matrix).textContent;
        })()`,
      );
      const text = String(result);
      if (budget === 0) {
        assert.doesNotMatch(text, /temrax agents review --written-by/u);
        assert.match(text, /0 USD/u);
      } else {
        assert.match(text, /temrax agents review --written-by/u);
        assert.match(text, budget === null ? /10 USD/u : /5 USD/u);
        assert.match(text, /Google.*base and candidate.*without attachments/u);
        assert.match(text, /schemaVersion 10/u);
        assert.match(text, /different model/u);
      }
    }
  }
});

test('printed page commands double-quote commas, spaces, and @ for PowerShell and cmd while falling back to single quotes for shell-active chars', () => {
  const quoted = renderInVm(
    BASE_FACTS,
    `({
      plain: agShellQuote('claude-opus-5-6:high'),
      comma: agShellQuote('caller,claude-sonnet-5-6:high,claude-haiku-5-5:low'),
      space: agShellQuote('src/a,packages/my pkg'),
      at: agShellQuote('@scope/pkg'),
      dollar: agShellQuote('a$b'),
      backtick: agShellQuote('a\`b'),
      dquote: agShellQuote('a"b'),
      backslash: agShellQuote('a\\\\b'),
      applyMulti: agBuildApplyCommand(
        {
          setup: 'review-and-qa',
          writers: ['claude', 'codex'],
          reviewers: ['gpt-6.1-sol:xhigh', 'gemini-4-neon:high'],
          qa: 'claude-opus-5-6:high',
          scope: 'src/a,packages/my pkg',
          pay: 'api',
        },
        'abcdef012345',
      ),
      applySingle: agBuildApplyCommand(
        {
          setup: 'review',
          writers: ['claude'],
          reviewers: ['gpt-6.1-sol:xhigh'],
          qa: '',
          scope: 'repository',
          pay: 'subscription',
        },
        'abcdef012345',
      ),
    })`,
  ).result as Record<string, string>;
  assert.equal(quoted.plain, 'claude-opus-5-6:high');
  assert.equal(quoted.comma, '"caller,claude-sonnet-5-6:high,claude-haiku-5-5:low"');
  assert.equal(quoted.space, '"src/a,packages/my pkg"');
  assert.equal(quoted.at, '"@scope/pkg"');
  assert.equal(quoted.dollar, "'a$b'");
  assert.equal(quoted.backtick, "'a`b'");
  assert.equal(quoted.dquote, `'a"b'`);
  assert.equal(quoted.backslash, "'a\\b'");
  assert.equal(
    quoted.applyMulti,
    'temrax agents apply --setup review-and-qa --writers "claude,codex" --reviewers "gpt-6.1-sol:xhigh,gemini-4-neon:high" --qa claude-opus-5-6:high --scope "src/a,packages/my pkg" --pay api --expect abcdef012345',
  );
  assert.equal(
    quoted.applySingle,
    'temrax agents apply --setup review --writers claude --reviewers gpt-6.1-sol:xhigh --pay subscription --expect abcdef012345',
  );
});

test('Router shows editable 10 USD default budget and emits --budget 10 when switching to API key first without a budget', () => {
  const base = makeAgentsData();
  const noBudget = {
    ...base,
    inEffectConfig: { ...base.inEffectConfig, route: 'subscription-only' },
    workingConfig: { ...base.workingConfig, route: 'subscription-only' },
    report: {
      ...base.report,
      inEffect: {
        ...base.report.inEffect,
        matrix: {
          ...base.report.inEffect.matrix,
          limits: { ...base.report.inEffect.matrix.limits, maxBudgetUsd: 0 },
        },
      },
      workingFolder: {
        ...base.report.workingFolder,
        matrix: {
          ...base.report.workingFolder.matrix,
          limits: { ...base.report.workingFolder.matrix.limits, maxBudgetUsd: 0 },
        },
      },
    },
  };
  const state = renderInVm(
    { ...BASE_FACTS, agents: noBudget as unknown as PageData['agents'] },
    `(() => {
      rtSetField(DATA.agents, 'pay', 'api');
      const afterApi = {
        current: rtCurrent(DATA.agents),
        cmd: rtBuildCommand(rtChanges(rtBaseline(DATA.agents), rtCurrent(DATA.agents)), '111111111111'),
      };
      rtSetField(DATA.agents, 'budget', 25);
      const afterEdit = {
        current: rtCurrent(DATA.agents),
        cmd: rtBuildCommand(rtChanges(rtBaseline(DATA.agents), rtCurrent(DATA.agents)), '111111111111'),
      };
      rtSetField(DATA.agents, 'pay', 'subscription');
      const afterBackFromEditedApi = {
        budget: rtCurrent(DATA.agents).budget,
        draft: RT_STATE.draft,
        cmd: rtBuildCommand(rtChanges(rtBaseline(DATA.agents), rtCurrent(DATA.agents)), '111111111111'),
      };
      // Direct budget edit while staying on Subscription keeps --budget.
      rtSetField(DATA.agents, 'budget', 25);
      const directBudgetCmd = rtBuildCommand(
        rtChanges(rtBaseline(DATA.agents), rtCurrent(DATA.agents)),
        '111111111111',
      );
      RT_STATE.draft = null;
      rtSetField(DATA.agents, 'pay', 'api');
      rtSetField(DATA.agents, 'pay', 'subscription');
      return { afterApi, afterEdit, afterBackFromEditedApi, directBudgetCmd, revertedDraft: RT_STATE.draft };
    })()`,
  ).result as {
    afterApi: { current: { budget: number; pay: string }; cmd: string };
    afterEdit: { current: { budget: number }; cmd: string };
    afterBackFromEditedApi: { budget: number; draft: unknown; cmd: string | null };
    directBudgetCmd: string;
    revertedDraft: unknown;
  };
  assert.equal(state.afterApi.current.pay, 'api');
  assert.equal(state.afterApi.current.budget, 10);
  assert.equal(state.afterApi.cmd, 'temrax agents set --pay api --budget 10 --expect 111111111111');
  assert.equal(state.afterEdit.current.budget, 25);
  assert.equal(
    state.afterEdit.cmd,
    'temrax agents set --pay api --budget 25 --expect 111111111111',
  );
  assert.equal(state.afterBackFromEditedApi.budget, 0);
  assert.equal(state.afterBackFromEditedApi.draft, null);
  assert.equal(state.afterBackFromEditedApi.cmd, null);
  assert.equal(state.directBudgetCmd, 'temrax agents set --budget 25 --expect 111111111111');
  assert.equal(state.revertedDraft, null);

  // Existing 5 USD stays 5 USD when switching to API key first.
  const fiveBudget = {
    ...noBudget,
    inEffectConfig: { ...noBudget.inEffectConfig, budgetInFile: true },
    workingConfig: { ...noBudget.workingConfig, budgetInFile: true },
    report: {
      ...noBudget.report,
      workingFolder: {
        ...noBudget.report.workingFolder,
        matrix: {
          ...noBudget.report.workingFolder.matrix,
          limits: { ...noBudget.report.workingFolder.matrix.limits, maxBudgetUsd: 5 },
        },
      },
    },
  };
  const fiveState = renderInVm(
    { ...BASE_FACTS, agents: fiveBudget as unknown as PageData['agents'] },
    `(() => {
      rtSetField(DATA.agents, 'pay', 'api');
      return {
        budget: rtCurrent(DATA.agents).budget,
        cmd: rtBuildCommand(rtChanges(rtBaseline(DATA.agents), rtCurrent(DATA.agents)), '111111111111'),
      };
    })()`,
  ).result as { budget: number; cmd: string };
  assert.equal(fiveState.budget, 5);
  assert.equal(fiveState.cmd, 'temrax agents set --pay api --expect 111111111111');

  // Explicit 0 USD in the file never turns into 10 silently; page warns and blocks copying until raised.
  const explicitZero = {
    ...noBudget,
    inEffectConfig: { ...noBudget.inEffectConfig, budgetInFile: true },
    workingConfig: { ...noBudget.workingConfig, budgetInFile: true },
  };
  // One independent table for the input, the pending list and the copied command.
  for (const [file, data] of [
    [null, noBudget],
    [0, explicitZero],
    [5, fiveBudget],
  ] as const) {
    for (const typed of [null, 0, 7]) {
      const result = renderInVm(
        { ...BASE_FACTS, agents: data as unknown as PageData['agents'] },
        `(() => {
          const set = (key,value) => rtSetField(DATA.agents,key,value);
          const read = () => {
            const current = rtCurrent(DATA.agents);
            const changes = rtChanges(rtBaseline(DATA.agents),current);
            const panel = drawRouter().flat(Infinity).filter(Boolean);
            function field(n) {
              return n.attrs?.['data-keep'] === 'rt-budget' ? n :
                (n.children || []).map(field).find(Boolean);
            }
            const input = panel.map(field).find(Boolean);
            return {
              budget:current.budget,
              shown:input.attrs.value,
              summary:changes.find(c=>c.key==='budget')?.summary,
              cmd:rtBuildCommand(changes,'111111111111'),
              text:panel.map(n=>n.textContent).join(' '),
              clear:()=>input.listeners.change[0]({target:{value:''}}),
            };
          };
          const typed = ${typed};
          if(typed !== null) set('budget',typed);
          set('pay','api');
          const api = read();
          set('pay','subscription');
          const back = read();
          set('pay','api');
          if(typed !== null) set('budget',typed);
          const afterInput = read();
          rtUndoField(DATA.agents,'budget');
          const undone = read();
          if(typed !== null) set('budget',typed);
          read().clear();
          const cleared = read();
          set('pay','subscription');
          return {api, back, afterInput, undone, cleared, finalDraft:RT_STATE.draft};
        })()`,
      ).result as Record<
        'api' | 'back' | 'afterInput' | 'undone' | 'cleared',
        { budget: number; shown: string; summary?: string; cmd: string | null; text: string }
      > & { finalDraft: unknown };
      const row = JSON.stringify({ file, typed });
      for (const [view, expected] of [
        [result.api, typed ?? file ?? 10],
        [result.afterInput, typed ?? file ?? 10],
        [result.undone, file ?? 10],
        [result.cleared, file ?? 10],
      ] as const) {
        assert.equal(view.budget, expected, row);
        assert.equal(view.shown, String(expected), row);
        if (expected !== file)
          assert.equal(
            view.summary,
            `Budget per job: ${expected.toFixed(2)} USD over an API key`,
            row,
          );
        else assert.equal(view.summary, undefined, row);
        if (expected === 0) {
          assert.match(view.text, /no paid job starts over an API key/u, row);
          assert.doesNotMatch(view.text, /temrax agents set --pay api/u, row);
        } else {
          const option = expected === file ? '' : ' --budget ' + expected;
          assert.equal(
            view.cmd,
            'temrax agents set --pay api' + option + ' --expect 111111111111',
            row,
          );
        }
      }
      assert.equal(result.back.shown, String(file ?? ''), row);
      assert.equal(result.back.cmd, null, row);
      assert.equal(result.finalDraft, null, row);
    }
  }

  const zeroState = renderInVm(
    { ...BASE_FACTS, agents: explicitZero as unknown as PageData['agents'] },
    `(() => {
      rtSetField(DATA.agents, 'pay', 'api');
      const blockedBudget = rtCurrent(DATA.agents).budget;
      const blockedNodes = drawRouter().flat(Infinity).filter(Boolean);
      const blockedText = blockedNodes.map((n) => n.textContent).join('\\n');
      const hasCopyAtZero = blockedText.includes('temrax agents set --pay api');
      rtSetField(DATA.agents, 'budget', 10);
      const raisedCmd = rtBuildCommand(
        rtChanges(rtBaseline(DATA.agents), rtCurrent(DATA.agents)),
        '111111111111',
      );
      return { blockedBudget, blockedText, hasCopyAtZero, raisedCmd };
    })()`,
  ).result as {
    blockedBudget: number;
    blockedText: string;
    hasCopyAtZero: boolean;
    raisedCmd: string;
  };
  assert.equal(zeroState.blockedBudget, 0);
  assert.match(zeroState.blockedText, /no paid job starts over an API key/u);
  assert.equal(zeroState.hasCopyAtZero, false);
  assert.equal(
    zeroState.raisedCmd,
    'temrax agents set --pay api --budget 10 --expect 111111111111',
  );

  // Explicit 0 USD with budgetPolicy "warn" never claims no paid job starts; it warns that charges are allowed while still refusing --pay api at 0.
  const warnZero = {
    ...explicitZero,
    report: {
      ...explicitZero.report,
      workingFolder: {
        ...explicitZero.report.workingFolder,
        matrix: {
          ...explicitZero.report.workingFolder.matrix,
          limits: { ...explicitZero.report.workingFolder.matrix.limits, budgetPolicy: 'warn' },
        },
      },
    },
  };
  const warnZeroState = renderInVm(
    { ...BASE_FACTS, agents: warnZero as unknown as PageData['agents'] },
    `(() => {
      rtSetField(DATA.agents, 'pay', 'api');
      const nodes = drawRouter().flat(Infinity).filter(Boolean);
      return { text: nodes.map((n) => n.textContent).join('\\n') };
    })()`,
  ).result as { text: string };
  assert.match(warnZeroState.text, /allows charges with a warning/u);
  assert.doesNotMatch(warnZeroState.text, /no paid job starts/u);
  assert.doesNotMatch(warnZeroState.text, /temrax agents set --pay api --expect/u);
});

test('Router preserves candidate-only release, shows sub-minute timeout as seconds, forwards --repository to keys commands, and marks unreadable config unavailable', () => {
  const base = makeAgentsData();
  const special = {
    ...base,
    report: {
      ...base.report,
      workingFolder: {
        ...base.report.workingFolder,
        matrix: {
          ...base.report.workingFolder.matrix,
          limits: { ...base.report.workingFolder.matrix.limits, timeoutMs: 90_000 },
          shares: [
            {
              provider: 'openai',
              operations: ['review'],
              sides: ['candidate'],
              attachments: false,
              withheld: [],
            },
          ],
        },
      },
    },
  };
  const routerCheck = renderInVm(
    {
      ...BASE_FACTS,
      project: { ...BASE_FACTS.project, startedWithRepository: true },
      agents: special as unknown as PageData['agents'],
    },
    `(() => {
      RT_STATE.keyFor = 'openai';
      const nodes = drawRouter().flat(Infinity).filter(Boolean);
      const beforeToggle = rtChanges(rtBaseline(DATA.agents), rtCurrent(DATA.agents));
      rtSetField(DATA.agents, 'share:openai', {
        operations: ['review'],
        sides: ['candidate'],
        attachments: true,
      });
      const afterToggleCmd = rtBuildCommand(
        rtChanges(rtBaseline(DATA.agents), rtCurrent(DATA.agents)),
        '111111111111',
      );
      return { nodes, beforeToggle, afterToggleCmd };
    })()`,
  ).result as { nodes: FakeNode[]; beforeToggle: unknown[]; afterToggleCmd: string };
  const routerText = textOf(routerCheck.nodes);
  assert.match(routerText, /90 s/u);
  assert.doesNotMatch(routerText, /2 minutes/u);
  const exactDurations = renderInVm(
    BASE_FACTS,
    `({ ms1: rtFormatDuration(1), ms500: rtFormatDuration(500), s90001: rtFormatDuration(90_001), s1500: rtFormatDuration(1_500), min1: rtFormatDuration(60_000) })`,
  ).result as Record<string, string>;
  assert.deepEqual(
    { ...exactDurations },
    {
      ms1: '1 ms',
      ms500: '500 ms',
      s90001: '90.001 s',
      s1500: '1.5 s',
      min1: '1 minute',
    },
  );
  assert.match(routerText, /candidate only/u);
  assert.match(routerText, /Run it in this project's folder\./u);
  assert.match(routerText, /temrax keys set openai/u);
  assert.doesNotMatch(routerText, /temrax keys set openai --repository/u);
  assert.equal(routerCheck.beforeToggle.length, 0);
  assert.match(routerCheck.afterToggleCmd, /--share openai:review:candidate:attachments/u);
  assert.doesNotMatch(routerCheck.afterToggleCmd, /--timeout/u);

  const localRouterText = textOf(
    renderInVm(
      { ...BASE_FACTS, agents: special as unknown as PageData['agents'] },
      `(() => { RT_STATE.keyFor = 'openai'; return drawRouter().flat(Infinity).filter(Boolean); })()`,
    ).result,
  );
  assert.match(localRouterText, /Run this in your terminal\./u);
  assert.doesNotMatch(localRouterText, /Run it in this project's folder\./u);

  // Unreadable or missing config shows "not available" and never invents default numbers.
  const noAgentsText = textOf(renderInVm({ ...BASE_FACTS, agents: null }, 'drawRouter()').result);
  assert.match(noAgentsText, /not available/iu);
  assert.doesNotMatch(noAgentsText, /Subscription only|30 minutes|10\.00 USD/u);

  const refusedRouter = {
    ...base,
    inEffectConfig: null,
    workingConfig: null,
    report: {
      ...base.report,
      inEffect: {
        state: 'refused',
        branch: 'origin/main',
        commit: null,
        code: 'config_refused',
        cause: 'Config cannot be read.',
        next: 'Fix temrax.config.json.',
      },
      workingFolder: {
        state: 'refused',
        code: 'config_refused',
        cause: 'Config cannot be read.',
        next: 'Fix temrax.config.json.',
      },
    },
  };
  const refusedText = textOf(
    renderInVm(
      { ...BASE_FACTS, agents: refusedRouter as unknown as PageData['agents'] },
      'drawRouter()',
    ).result,
  );
  assert.match(refusedText, /Router settings not available/u);
  assert.doesNotMatch(refusedText, /Subscription only|30 minutes/u);

  // Populated schemaVersion < 7 shows the upgrade note and hides Edit controls on both Agents and Router.
  const v6Populated = {
    ...base,
    inEffectConfig: { ...base.inEffectConfig, schemaVersion: 6 },
    workingConfig: { ...base.workingConfig, schemaVersion: 6 },
  };
  const v6Text = renderInVm(
    { ...BASE_FACTS, agents: v6Populated as unknown as PageData['agents'] },
    `({
      agents: drawAgents().flat(Infinity).filter(Boolean).map((n) => n.textContent).join('\\n'),
      router: drawRouter().flat(Infinity).filter(Boolean).map((n) => n.textContent).join('\\n'),
    })`,
  ).result as { agents: string; router: string };
  assert.match(v6Text.agents, /schemaVersion 7 or newer first.*temrax init.*update schemaVersion/u);
  assert.doesNotMatch(v6Text.agents, /Edit agents/u);
  assert.match(v6Text.router, /schemaVersion 7 or newer first.*temrax init.*update schemaVersion/u);
});

test('leaving the name field keeps the first click on Keep change', () => {
  const data = { ...BASE_FACTS, agents: makeAgentsData() as unknown as PageData['agents'] };
  const { result } = renderInVm(
    data,
    `(() => {
    AG_STATE.edit = true;
    agOpenEditor(DATA.agents,'add','','claude-code',{callerModel:true},'ag-add-agent');
    function walk(node) {
      return typeof node === 'string' ? [] : [node,...(node.children || []).flatMap(walk)];
    }
    const nodes=drawAgents().flat(Infinity).filter(Boolean).flatMap(walk);
    const name=nodes.find(n=>n.attrs?.['data-keep']==='ag-ed-agent');
    const keep=nodes.find(n=>n.tag==='button' && n.textContent==='Keep change');
    const event={target:{value:'new-helper'}};
    name.listeners.input[0](event);
    let replaced = false;
    agRedraw = () => { replaced = true; };
    name.listeners.change?.[0]?.(event);
    if (replaced) return false;
    keep.listeners.click[0]({});
    return AG_STATE.staged.has(agCellKey('new-helper','claude-code'));
  })()`,
  );
  assert.equal(result, true);
});

test('Agents keeps the vendor for a model known only to the live list', () => {
  const command = renderInVm(
    BASE_FACTS,
    `agBuildSetCommand(
      [{ agent: 'implementer', starter: 'codex', models: [{ provider: 'openai', model: 'list-only', effort: 'high' }] }],
      '111111111111', [], [], { openai: { names: ['list-only'] } },
    )`,
  ).result;
  assert.equal(
    command,
    'temrax agents set --agent implementer --client codex --models openai/list-only:high --expect 111111111111',
  );
});

test('Agents prefixes duplicate-vendor model names, limits QA/work router replacements without dropping existing ones, shows client code-review, and refuses non-Anthropic first QA model', () => {
  const base = makeAgentsData();
  const cmdWithDup = renderInVm(
    BASE_FACTS,
    `agBuildSetCommand(
      [{ agent: 'implementer', starter: 'codex', remove: false, callerModel: false, models: [{ provider: 'google', model: 'shared-model', effort: 'high' }] }],
      '111111111111',
      [
        { provider: 'openai', model: 'shared-model' },
        { provider: 'google', model: 'shared-model' },
      ],
      [],
    )`,
  ).result as string;
  assert.equal(
    cmdWithDup,
    'temrax agents set --agent implementer --client codex --models google/shared-model:high --expect 111111111111',
  );

  // QA agent named by qa.required (not hardcoded qa-engineer) with two existing models
  // (non-Anthropic first), plus a client agent named code-review.
  const qaAndReview = {
    ...base,
    qaProviders: ['anthropic'],
    workingConfig: {
      ...base.workingConfig,
      qaRequired: ['custom-plan-gate'],
    },
    report: {
      ...base.report,
      workingFolder: {
        ...base.report.workingFolder,
        matrix: {
          ...base.report.workingFolder.matrix,
          matrix: [
            {
              agent: 'custom-plan-gate',
              set: {
                temrax: {
                  callerModel: false,
                  profiles: [
                    {
                      id: 'openai-qa',
                      provider: 'openai',
                      family: 'gpt',
                      model: 'gpt-6.1-sol',
                      effort: 'high',
                    },
                    {
                      id: 'claude-qa',
                      provider: 'anthropic',
                      family: 'claude',
                      model: 'claude-opus-5-6',
                      effort: 'high',
                    },
                  ],
                },
              },
            },
            {
              agent: 'qa-engineer',
              set: {
                temrax: {
                  callerModel: false,
                  profiles: [
                    {
                      id: 'openai-unrequired',
                      provider: 'openai',
                      family: 'gpt',
                      model: 'gpt-6.1-sol',
                      effort: 'high',
                    },
                  ],
                },
              },
            },
            {
              agent: 'code-review',
              set: {
                'claude-code': {
                  callerModel: false,
                  profiles: [
                    {
                      id: 'cr-1',
                      provider: 'anthropic',
                      family: 'claude',
                      model: 'claude-opus-5-6',
                      effort: 'high',
                    },
                  ],
                },
              },
            },
          ],
          agents: [
            {
              id: 'openai-qa',
              provider: 'openai',
              family: 'gpt',
              model: 'gpt-6.1-sol',
              effort: 'high',
              agent: 'custom-plan-gate',
              duty: 'qa',
              writtenBy: null,
              place: 1,
              required: 'repository',
              risks: [],
              access: {
                payments: ['api'],
                keyName: 'TEMRAX_OPENAI_API_KEY',
                ready: true,
                check: null,
                code: null,
              },
              priced: true,
              effortAccepted: true,
              refusal: null,
            },
          ],
        },
      },
    },
  };
  const checked = renderInVm(
    { ...BASE_FACTS, agents: qaAndReview as unknown as PageData['agents'] },
    `(() => {
      AG_STATE.edit = true;
      const matrixNodes = drawAgents().flat(Infinity).filter(Boolean);
      const matrixText = matrixNodes.map((n) => n.textContent).join('\\n');
      const findBtn = (nodes, text) =>
        nodes.flatMap((r) =>
          (function walk(n) {
            const out = n.tag === 'button' && n.textContent === text ? [n] : [];
            for (const c of n.children || []) if (typeof c !== 'string') out.push(...walk(c));
            return out;
          })(r),
        )[0];
      const findKeep = (nodes, key) =>
        nodes.flatMap((r) =>
          (function walk(n) {
            const out = n.attrs?.['data-keep'] === key ? [n] : [];
            for (const c of n.children || []) if (typeof c !== 'string') out.push(...walk(c));
            return out;
          })(r),
        )[0];
      const findAlert = (nodes) =>
        nodes.flatMap((r) =>
          (function walk(n) {
            const out = n.attrs?.role === 'alert' ? [n] : [];
            for (const c of n.children || []) if (typeof c !== 'string') out.push(...walk(c));
            return out;
          })(r),
        )[0];
      const qaChoice = DATA.agents.report.workingFolder.matrix.matrix[0].set.temrax;
      agOpenEditor(DATA.agents, 'cell', 'custom-plan-gate', 'temrax', qaChoice, 'ag-cell:custom-plan-gate:temrax');
      const editorNodes = drawAgents().flat(Infinity).filter(Boolean);
      const editorText = editorNodes.map((n) => n.textContent).join('\\n');
      const hasAddReplacement = editorText.includes('+ Add replacement');
      // 1. Direct non-Anthropic first model -> refused with role="alert".
      findBtn(editorNodes, 'Keep change').listeners.click[0]({});
      const alertText = findAlert(drawAgents().flat(Infinity).filter(Boolean))?.textContent ?? null;
      // 2. Valid counterpart: Anthropic first with foreign replacement behind -> allowed and preserves replacement.
      findKeep(drawAgents().flat(Infinity).filter(Boolean), 'ag-ed-up:1').listeners.click[0]({});
      findBtn(drawAgents().flat(Infinity).filter(Boolean), 'Keep change').listeners.click[0]({});
      const stagedQa = AG_STATE.staged.get(agCellKey('custom-plan-gate', 'temrax'));
      // 3. Removing first Anthropic model so foreign replacement becomes first -> refused.
      agOpenEditor(DATA.agents, 'cell', 'custom-plan-gate', 'temrax', agEditToChoice(stagedQa), 'ag-cell:custom-plan-gate:temrax');
      findKeep(drawAgents().flat(Infinity).filter(Boolean), 'ag-ed-remove:0').listeners.click[0]({});
      findBtn(drawAgents().flat(Infinity).filter(Boolean), 'Keep change').listeners.click[0]({});
      const removeAlert = findAlert(drawAgents().flat(Infinity).filter(Boolean))?.textContent ?? null;
      agCloseEditor();
      // 4. Non-required qa-engineer accepts OpenAI first model cleanly.
      const unreqChoice = DATA.agents.report.workingFolder.matrix.matrix[1].set.temrax;
      agOpenEditor(DATA.agents, 'cell', 'qa-engineer', 'temrax', unreqChoice, 'ag-cell:qa-engineer:temrax');
      findBtn(drawAgents().flat(Infinity).filter(Boolean), 'Keep change').listeners.click[0]({});
      const unreqError = AG_STATE.editor?.error ?? null;
      // 5. Other edits (code-review) stay possible while broken QA file is loaded.
      AG_STATE.staged.clear();
      const crChoice = DATA.agents.report.workingFolder.matrix.matrix[2].set['claude-code'];
      agOpenEditor(DATA.agents, 'cell', 'code-review', 'claude-code', crChoice, 'ag-cell:code-review:claude-code');
      AG_STATE.editor.models[0].effort = 'low';
      findBtn(drawAgents().flat(Infinity).filter(Boolean), 'Keep change').listeners.click[0]({});
      const otherProblem = agChangesProblem(
        DATA.agents,
        [...AG_STATE.staged.values()],
        'set',
        DATA.agents.report.workingFolder.matrix,
      );
      // 6. Add an agent: choosing Router column first and then typing a required QA role hides + Add replacement immediately.
      agOpenEditor(DATA.agents, 'add', '', 'claude-code', null, 'ag-edit-toggle');
      const starterSel = findKeep(drawAgents().flat(Infinity).filter(Boolean), 'ag-ed-starter');
      starterSel.listeners.change[0]({ target: { value: 'temrax' } });
      const nameInput = findKeep(drawAgents().flat(Infinity).filter(Boolean), 'ag-ed-agent');
      nameInput.listeners.input[0]({ target: { value: 'custom-plan-gate', selectionStart: 16 } });
      const addQaNodes = drawAgents().flat(Infinity).filter(Boolean);
      const addQaHasReplacement = addQaNodes.map((n) => n.textContent).join('\\n').includes('+ Add replacement');
      const addQaModelCount = AG_STATE.editor.models.length;
      agCloseEditor();
      return {
        matrixText,
        editorText,
        hasAddReplacement,
        addQaHasReplacement,
        addQaModelCount,
        alertText,
        removeAlert,
        unreqError,
        otherProblem,
        stagedModels: stagedQa?.models?.map((m) => m.provider) ?? [],
      };
    })()`,
  ).result as {
    matrixText: string;
    editorText: string;
    hasAddReplacement: boolean;
    addQaHasReplacement: boolean;
    addQaModelCount: number;
    alertText: string | null;
    removeAlert: string | null;
    unreqError: string | null;
    otherProblem: string | null;
    stagedModels: string[];
  };
  assert.match(checked.matrixText, /code-review/u);
  assert.match(checked.matrixText, /Edit code-review in Claude Code|claude-opus-5-6/u);
  assert.match(checked.matrixText, /Only the first model runs\./u);
  assert.match(checked.matrixText, /must be from Anthropic/u);
  assert.equal(checked.hasAddReplacement, false);
  assert.equal(checked.addQaHasReplacement, false);
  assert.equal(checked.addQaModelCount, 1);
  assert.match(checked.editorText, /Only the first model runs for a QA plan/u);
  assert.match(checked.alertText ?? '', /must be from Anthropic/u);
  assert.match(checked.removeAlert ?? '', /must be from Anthropic/u);
  assert.equal(checked.unreqError, null);
  assert.equal(checked.otherProblem, null);
  assert.deepEqual(checked.stagedModels, ['anthropic', 'openai']);
});

test('Cost, Detail, and Performance render cleanly without Map.groupBy', () => {
  const outcomes = [makeOutcome({ id: 'O1' }), makeOutcome({ id: 'O2', state: 'proof_open' })];
  const cost = makeCostModel(outcomes, true);
  const data: PageData = { ...BASE_FACTS, cost, overview: overviewSummary(cost) };
  const json = dataOf(renderPage(data));
  const dataEl = makeNode('script');
  dataEl.textContent = JSON.stringify(json);
  const fakeDocument = {
    getElementById: (id: string) => (id === 'data' ? dataEl : makeNode('div')),
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
  };
  const FakeMap = class extends Map {};
  Object.defineProperty(FakeMap, 'groupBy', { value: undefined });
  const scripts = [
    'parts.js',
    'figures.js',
    'outcomes.js',
    'detail.js',
    'cost.js',
    'performance.js',
  ]
    .map(readPage)
    .join('\n');
  const rendered = runInNewContext(
    `${scripts}
    function showAreas() {}
    ({
      setups: setupsOf(COST.outcomes).length,
      phases: phasesOf(COST.outcomes).length,
      roles: rolesOf(COST.outcomes).length,
      choices: setupChoices('implementer').length,
      reason: reasonList([{ name: 'Cost', why: 'no price' }]) !== null,
      compare: COMPARISONS.setup.sides(COST, {}) !== undefined,
    })`,
    {
      document: fakeDocument,
      Map: FakeMap,
      Intl,
      Date,
      Math,
      Object,
      Array,
      Set,
      JSON,
      String,
      Number,
      BigInt,
      URLSearchParams,
    },
  ) as Record<string, unknown>;
  assert.equal(typeof rendered.setups, 'number');
  assert.equal(rendered.reason, true);
});

test('Agents redraw helper preserves keyboard focus across editor and undo actions and detail copy announces success', async () => {
  // 1. Successful copy in detail.js announces "Copied." in live status region.
  const fullId = 'abcdef0123456789abcdef0123456789abcdef01';
  const dataEl = makeNode('script');
  dataEl.textContent = JSON.stringify(dataOf(renderPage(BASE_FACTS)));
  const copyDoc = {
    getElementById: (id: string) => (id === 'data' ? dataEl : makeNode('div')),
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
  };
  const copyScripts = ['parts.js', 'figures.js', 'outcomes.js', 'detail.js']
    .map(readPage)
    .join('\n');
  const idNode = runInNewContext(
    `${copyScripts}\nidentifier(${JSON.stringify(fullId)}, 'the commit')`,
    {
      document: copyDoc,
      navigator: { clipboard: { writeText: () => Promise.resolve() } },
      Intl,
      Date,
      Math,
      Object,
      Array,
      Set,
      Map,
      JSON,
      String,
      Number,
      BigInt,
      URLSearchParams,
    },
  ) as FakeNode;
  const copyBtn = findAll(idNode, (n) => n.tag === 'button')[0]!;
  await (copyBtn.listeners.click?.[0] as unknown as () => Promise<void>)();
  const statusNode = findAll(idNode, (n) => n.attrs.role === 'status')[0]!;
  assert.equal(statusNode.textContent, 'Copied.');

  // 2. Focus preserved across Add replacement, Move up/down, Remove, and refused Keep change.
  const h2Base = makeAgentsData();
  const h2Data: PageData = {
    ...BASE_FACTS,
    agents: {
      ...h2Base,
      report: {
        ...h2Base.report,
        workingFolder: {
          ...h2Base.report.workingFolder,
          matrix: {
            ...h2Base.report.workingFolder.matrix,
            matrix: h2Base.report.inEffect.matrix.matrix,
          },
        },
      },
    } as unknown as PageData['agents'],
  };
  const agDataEl = makeNode('script');
  agDataEl.textContent = JSON.stringify(dataOf(renderPage(h2Data)));
  let renderedMain = makeNode('main');
  const focusState: { current: FakeNode | null } = { current: null };
  const attach = (node: FakeNode) => {
    const ext = node as FakeNode & {
      focus: () => void;
      getAttribute: (k: string) => string | null;
      disabled: boolean;
    };
    ext.focus = () => {
      focusState.current = node;
    };
    ext.getAttribute = (k: string) => node.attrs[k] ?? null;
    Object.defineProperty(ext, 'disabled', {
      get: () => Object.hasOwn(node.attrs, 'disabled'),
    });
    return node;
  };
  const agDoc = {
    get activeElement() {
      return focusState.current;
    },
    getElementById: (id: string) => (id === 'data' ? agDataEl : makeNode('div')),
    createElement: (tag: string) => attach(makeNode(tag)),
    createElementNS: (_ns: string, tag: string) => attach(makeNode(tag)),
    querySelector: (selector: string) => {
      const editor = findAll(renderedMain, (n) => n.attrs['aria-label'] === 'Edit agent cell')[0];
      if (!editor) return null;
      if (selector.includes('input') || selector.includes('select'))
        return findAll(editor, (n) => n.tag === 'input' || n.tag === 'select')[0] ?? null;
      return findAll(editor, (n) => n.tag === 'button')[0] ?? null;
    },
    querySelectorAll: (selector: string) =>
      selector === '[data-keep]'
        ? findAll(renderedMain, (n) => Object.hasOwn(n.attrs, 'data-keep'))
        : [],
  };
  const agScripts = [
    'parts.js',
    'figures.js',
    'outcomes.js',
    'detail.js',
    'overview.js',
    'agents.js',
  ]
    .map(readPage)
    .join('\n');
  runInNewContext(
    `${agScripts}\nfunction show() { __setMain(drawAgents().flat(Infinity)); }\nAG_STATE.edit = true;\nshow();`,
    {
      document: agDoc,
      __setMain: (nodes: FakeNode[]) => {
        renderedMain = makeNode('main');
        renderedMain.append(...nodes.filter(Boolean));
      },
      Intl,
      Date,
      Math,
      Object,
      Array,
      Set,
      Map,
      JSON,
      String,
      Number,
      BigInt,
      URLSearchParams,
    },
  );
  const firstCell = findAll(renderedMain, (n) =>
    (n.attrs['data-keep'] ?? '').startsWith('ag-cell:'),
  )[0]!;
  firstCell.listeners.click?.[0]?.({});
  const addBtn = findAll(renderedMain, (n) => n.attrs['data-keep'] === 'ag-ed-add')[0]!;
  addBtn.listeners.click?.[0]?.({});
  assert.equal(focusState.current?.attrs['data-keep'], 'ag-ed-model:1');

  const moveUp = findAll(renderedMain, (n) => n.attrs['data-keep'] === 'ag-ed-up:1')[0]!;
  moveUp.listeners.click?.[0]?.({});
  // Index 0's Move up is disabled, so focus lands cleanly on ag-ed-down:0.
  assert.equal(focusState.current?.attrs['data-keep'], 'ag-ed-down:0');

  const remove1 = findAll(renderedMain, (n) => n.attrs['data-keep'] === 'ag-ed-remove:1')[0]!;
  remove1.listeners.click?.[0]?.({});
  assert.equal(focusState.current?.attrs['data-keep'], 'ag-ed-model:0');

  // Refused Keep change (duplicate model+effort after adding another identical row) keeps focus on Keep change and renders role="alert".
  findAll(renderedMain, (n) => n.attrs['data-keep'] === 'ag-ed-add')[0]!.listeners.click?.[0]?.({});
  const keepBtn = findAll(renderedMain, (n) => n.attrs['data-keep'] === 'ag-ed-keep')[0]!;
  keepBtn.listeners.click?.[0]?.({});
  assert.equal(focusState.current?.attrs['data-keep'], 'ag-ed-keep');
  const alertEl = findAll(renderedMain, (n) => n.attrs.role === 'alert')[0];
  assert.ok(alertEl && alertEl.textContent.length > 0);
});

test('the live shell displays three complete observations and recovers from a missed read', async () => {
  const elements = new Map(
    ['data', 'main', 'areas', 'project', 'theme', 'live-status'].map((id) => [id, makeNode('div')]),
  );
  const root = { dataset: { theme: 'dark', connection: '' } };
  const document = {
    hidden: true,
    documentElement: root,
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: makeNode,
    createElementNS: (_ns: string, name: string) => makeNode(name),
    querySelectorAll: () => [],
  };
  let generation = 1;
  let offline = false;
  let stall = false;
  let timeout = 0;
  let problem = '';
  let tick = 0;
  let next: (() => Promise<void>) | undefined;
  let snapshots = 0;
  const script = /<script>([\s\S]+?)<\/script>/u.exec(liveShell().html)![1]!;
  const status = () => elements.get('live-status')!.textContent;
  const project = () => elements.get('project')!.textContent;
  const context = {
    document,
    URLSearchParams,
    AbortSignal: {
      timeout(ms: number) {
        timeout = ms;
        return AbortSignal.timeout(ms);
      },
    },
    location: { hash: '', protocol: 'http:' },
    sessionStorage: { getItem: () => 'toy' },
    performance: { now: () => tick },
    setTimeout: (callback: () => Promise<void>) => {
      next = callback;
    },
    clearTimeout() {
      next = undefined;
    },
    setInterval() {},
    addEventListener() {},
    fetch: async (path: string) => {
      if (stall) {
        tick += 15_000;
        throw Error('request timed out');
      }
      if (offline) throw Error('no connection');
      const cost = makeCostModel([makeOutcome({ id: 'LIVE.' + generation })]);
      const data = {
        ...BASE_FACTS,
        cost,
        overview: overviewSummary(cost),
        project: { name: 'toy-' + generation, github: null },
        collectedAt: generation === 1 ? null : '2030-01-0' + generation + 'T01:02:00Z',
      };
      if (path === '/snapshot') snapshots++;
      const state = {
        generation,
        stale: !!problem,
        problem,
        refreshing: false,
        overview: { ...data, cost: null, outcomeCount: 1 },
      };
      return { ok: true, json: () => (path === '/state' ? state : data) };
    },
  };
  runInNewContext(script, context);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(project(), 'toy-1');
  assert.match(status(), /Collection time unknown/u);
  assert.equal(elements.get('areas')!.children.length, 5);
  assert.ok(next);
  generation++;
  await next();
  assert.equal(project(), 'toy-2');
  assert.match(status(), /2030-01-02 01:02 UTC/u);
  problem = 'Another collection is still running.';
  await next();
  assert.ok(status().includes(problem));
  assert.equal(project(), 'toy-2');
  offline = true;
  await next();
  assert.match(status(), /Reconnecting/u);
  offline = false;
  problem = '';
  generation++;
  tick += 1_000;
  await next();
  assert.equal(project(), 'toy-3');
  assert.equal(snapshots, 3);
  assert.match(status(), /2030-01-03 01:02 UTC/u);
  stall = true;
  await next();
  assert.match(status(), /Reconnecting/u);
  assert.equal(project(), 'toy-3');
  stall = false;
  tick += 1_000;
  await next();
  assert.match(status(), /Live[.]/u);
  offline = true;
  await next();
  // A background tab can wake after the retry window. Give it a full read.
  tick += 60_000;
  offline = false;
  await next();
  assert.equal(timeout, 15_000);
  assert.match(status(), /Live[.]/u);
  offline = true;
  await next();
  const latePoll = next;
  tick += 15_000;
  await next();
  assert.equal(root.dataset.connection, 'closed');
  assert.match(status(), /Live updates stopped.*2030-01-03 01:02 UTC/u);
  assert.equal(project(), 'toy-3');
  assert.equal(next, undefined);
  offline = false;
  generation++;
  await latePoll();
  assert.match(status(), /Live updates stopped/u);
  assert.equal(project(), 'toy-3');
  assert.equal(next, undefined);
});

test('Cost waits for details and a live redraw keeps all rows, an open row and the search selection', () => {
  const main = makeNode('main');
  const data = makeNode('script');
  const project = makeNode('span');
  const location = { hash: '#/cost', protocol: 'http:' };
  const figures = (count: number) =>
    makeCostModel(Array.from({ length: count }, (_, i) => makeOutcome({ id: 'LIVE.' + i })));
  data.textContent = JSON.stringify({ ...BASE_FACTS, outcomeCount: 14 });
  let focused: FakeNode | undefined;
  let selection: unknown[] = [];
  const document = {
    documentElement: { dataset: { theme: 'dark' } },
    get activeElement() {
      return focused;
    },
    getElementById(id: string) {
      if (id === 'opening') return null;
      if (id === 'main') return main;
      if (id === 'data') return data;
      return id === 'project' ? project : makeNode('div');
    },
    createElement(tag: string) {
      const node = makeNode(tag);
      if (tag === 'input')
        Object.assign(node, {
          type: 'search',
          focus() {
            focused = node;
          },
          setSelectionRange(...args: unknown[]) {
            selection = args;
          },
        });
      return node;
    },
    createElementNS: (_ns: string, name: string) => makeNode(name),
  };
  const search = () => findAll(main, (node) => node.attrs.type === 'search')[0]!;
  main.contains = (target) => target === search();
  main.querySelector = (selector) => (selector === 'input[type="search"]' ? search() : null);
  const script = /<script>([\s\S]+?)<\/script>/u.exec(renderPage(BASE_FACTS))![1]!;
  const redraw = runInNewContext(script + '\napplyGeneration', {
    document,
    location,
    URLSearchParams,
    addEventListener() {},
    history: {
      replaceState(_state: unknown, _title: string, hash: string) {
        location.hash = hash;
      },
    },
  });
  assert.match(main.textContent, /Loading details/u);
  assert.doesNotMatch(main.textContent, /No verified outcome yet/u);
  redraw({ ...BASE_FACTS, cost: figures(14) });
  focused = search();
  Object.assign(focused, {
    value: 'LIVE',
    selectionStart: 1,
    selectionEnd: 3,
    selectionDirection: 'backward',
  });
  focused.listeners.input![0]!(null);
  const more = findAll(
    main,
    (node) => node.textContent === 'Show all' && node.tag === 'button',
  )[0]!;
  more.listeners.click![0]!(null);
  const first = findAll(main, (node) => node.attrs.class === 'ui-row')[0]!;
  first.listeners.click![0]!({ detail: 0, target: { closest: () => first } });
  const row = () =>
    findAll(main, (node) => node.attrs['aria-expanded'] === 'true')[0]?.attrs['data-keep'];
  const opened = row();
  assert.ok(opened);
  const before = focused;
  redraw({ ...BASE_FACTS, cost: figures(15) });
  assert.match(main.textContent, /15 of 15 shown/u);
  assert.equal(row(), opened);
  assert.notEqual(focused, before);
  assert.equal(focused, search());
  assert.equal(Reflect.get(search(), 'value'), 'LIVE');
  assert.deepEqual(selection, [1, 3, 'backward']);
});

test('Router shows and copies the exact fractional budget per job', () => {
  const results = renderInVm(
    { ...BASE_FACTS, agents: makeAgentsData() as unknown as PageData['agents'] },
    `(() => {
      const base=rtBaseline(DATA.agents);
      return [0.005,0.001,1e-7].map(budget=>{
        const current={...base,budget};
        const changes=rtChanges(base,current);
        return {summary:changes.find(c=>c.key==='budget').summary,command:rtBuildCommand(changes,'111111111111'),shown:rtPaymentAndLimits(DATA.agents,current,false).textContent};
      });
    })()`,
  ).result as { summary: string; command: string; shown: string }[];
  for (const [i, amount] of ['0.005', '0.001', '0.0000001'].entries()) {
    const row = results[i]!;
    assert.equal(row.summary, `Budget per job: ${amount} USD over an API key`);
    assert.equal(row.command, `temrax agents set --budget ${amount} --expect 111111111111`);
    assert.ok(row.shown.includes(`${amount} USD per job over an API key`));
  }
});

for (const review of [false, true]) {
  test(`Agents setup preserves the paths and payment of an unassigned ${review ? 'review' : 'QA'} rule`, async (t) => {
    const project = makeProject(t, {
      ...verifyOnly,
      schemaVersion: 8,
      ...(review ? { review: { required: [{ role: 'review', paths: 'repository' }] } } : {}),
      qa: { required: [{ role: 'qa-engineer', paths: ['src/'] }] },
    });
    const agents = await agentsModel({ repository: project.folder, git: gitPath() }, project.host);
    const panel = String(
      renderInVm(
        { ...BASE_FACTS, agents },
        `(() => {
      const choice=agInitSetup(DATA.agents);
      choice.setup='review-and-qa';
      choice.writers=['claude'];
      return agEmptyPanel(DATA.agents).textContent;
    })()`,
      ).result,
    );
    assert.match(panel, review ? /API key first.*10 USD/u : /subscriptions only/u);
    assert.ok(
      panel.includes(
        'Required review for ' +
          (review ? 'the whole repository' : 'src/') +
          ' by another model family',
      ),
      panel,
    );
    assert.match(panel, /QA plan required for src\/\./u);
    assert.doesNotMatch(panel, /--scope/u);
    const command =
      /temrax agents apply --setup review-and-qa --writers claude --expect [a-f0-9]{12}/u.exec(
        panel,
      )?.[0];
    assert.ok(command, panel);
    const answer = await project.run(
      ...command.split(' ').slice(1),
      '--repository',
      project.folder,
    );
    assert.equal(answer.exit, EXIT.passed, answer.text);
    const saved = JSON.parse(readFileSync(join(project.folder, 'temrax.config.json'), 'utf8'));
    assert.deepEqual(saved.review.required[0].paths, review ? 'repository' : ['src/']);
    assert.deepEqual(saved.qa.required[0].paths, ['src/']);
    assert.equal(saved.router.maxBudgetUsd, review ? 10 : undefined);
    assert.equal(saved.router.route, review ? undefined : 'subscription-only');
  });
}

test('A manual router role alone does not announce a data grant', async (t) => {
  const project = makeProject(t, verifyOnly);
  const agents = await agentsModel({ repository: project.folder, git: gitPath() }, project.host);
  const panel = String(
    renderInVm(
      { ...BASE_FACTS, agents },
      `(() => {
    AG_STATE.staged.set('secondary@@temrax',{agent:'secondary',starter:'temrax',remove:false,models:[{provider:'google',model:'gemini-4-neon',effort:'high'}]});
    return agPendingPanel(DATA.agents,DATA.agents.report.workingFolder.matrix).textContent;
  })()`,
    ).result,
  );
  assert.match(panel, /--agent secondary/u);
  assert.doesNotMatch(panel, /may receive project data/u);
});

test('Image checker names the candidate side inherited from another operation', async (t) => {
  const project = makeProject(t, {
    ...verifyOnly,
    schemaVersion: 10,
    security: {
      providerData: [
        { provider: 'openai', operations: ['qa'], sides: ['candidate'], attachments: false },
      ],
    },
  });
  const agents = await agentsModel({ repository: project.folder, git: gitPath() }, project.host);
  const panels = renderInVm(
    { ...BASE_FACTS, agents },
    `(() => {
    const data=DATA.agents;
    const working=data.report.workingFolder;
    const image={agent:'image-checker',starter:'temrax',remove:false,models:[{provider:'openai',model:'gpt-6.1-terra',effort:'max'}]};
    AG_STATE.edit=true;
    AG_STATE.staged.set('image-checker@@temrax',image);
    return [agOptionalAgents({optional:[{agent:image.agent,model:'gpt-6.1-terra:max',description:'Check pictures'}]},working.fingerprint,data).filter(Boolean).map(n=>n.textContent).join(' '), agImageEditor(data,working.matrix).textContent,agPendingPanel(data,working.matrix).textContent];
  })()`,
  ).result as string[];
  for (const panel of panels)
    assert.match(
      panel,
      /OpenAI may receive project data for .*review.*\(base and candidate, with attachments\)/u,
    );
});

test('V1.384: cards switch to the new rule as soon as any post-update delivery exists while keeping pure-earlier and legacy views unchanged', () => {
  const expensiveEarlier = makeOutcome({
    id: 'OLD-1',
    state: 'earlier',
    cost: {
      valued: 1,
      min: '9000000000',
      max: '9000000000',
      upper: 0,
      lower: 0,
      interval: false,
      gaps: {},
    },
  });
  const cheapNew = (
    id: string,
    state: Outcome['state'],
    landedAt: string | null = '2026-12-30T10:00:00.000Z',
  ) =>
    makeOutcome({
      id,
      state,
      landedAt,
      refusedAt: state === 'refused' ? '2026-12-30T10:00:00.000Z' : null,
      cost: {
        valued: 1,
        min: '2000000000',
        max: '2000000000',
        upper: 0,
        lower: 0,
        interval: false,
        gaps: {},
      },
    });

  // 1. P132 tierA-54 / g10: 1 earlier + 1 proof_open (0 verified, proofsStarted: true)
  const proofOpenModel = makeCostModel([expensiveEarlier, cheapNew('NEW-PO', 'proof_open')], true);
  const poCompact = overviewSummary(proofOpenModel);
  assert.ok(poCompact);
  assert.equal(poCompact.previous, false);
  assert.equal(poCompact.verified, 0);
  assert.equal(poCompact.landed, 1);
  assert.equal(poCompact.proofOpen, 1);
  assert.equal(poCompact.oldCount, 1);
  assert.equal(poCompact.outcomeCount, 1);
  const poFromFull = textOf(
    renderInVm({ ...BASE_FACTS, cost: proofOpenModel, overview: poCompact }, 'ovFiguresPanel()')
      .result,
  );
  const poFromCompact = textOf(
    renderInVm({ ...BASE_FACTS, cost: null, overview: poCompact }, 'ovFiguresPanel()').result,
  );
  assert.equal(poFromCompact, poFromFull);
  assert.match(poFromFull, /0 of 1 landed/u);
  assert.match(poFromFull, /1 change with checks passed, proof open/u);
  assert.match(poFromFull, /1 earlier before 1\.6\.0/u);
  // Earlier $9.00 stays out of figuresOf recorded / lost (only new $2.00 appears)
  const poFigs = renderInVm(
    { ...BASE_FACTS, cost: proofOpenModel, overview: poCompact },
    '(() => { const f = figuresOf(COST); return { previous: f.previous, verified: f.verified, landed: f.landed, proofOpen: f.proofOpen, oldCount: f.oldCount, recorded: money(f.recorded), lost: money(f.lost) }; })()',
  ).result as {
    previous: boolean;
    verified: number;
    landed: number;
    proofOpen: number;
    oldCount: number;
    recorded: string | null;
    lost: string | null;
  };
  assert.deepEqual(
    { ...poFigs },
    {
      previous: false,
      verified: 0,
      landed: 1,
      proofOpen: 1,
      oldCount: 1,
      recorded: '2.00',
      lost: '2.00',
    },
  );

  // 2. P132 tierA-498: 1 earlier + 1 not_verified (0 verified, proofsStarted: true)
  const notVerModel = makeCostModel([expensiveEarlier, cheapNew('NEW-NV', 'not_verified')], true);
  const nvCompact = overviewSummary(notVerModel);
  assert.ok(nvCompact);
  assert.equal(nvCompact.previous, false);
  assert.equal(nvCompact.verified, 0);
  assert.equal(nvCompact.landed, 1);
  assert.equal(nvCompact.proofOpen, 0);
  assert.equal(nvCompact.oldCount, 1);
  const nvFromFull = textOf(
    renderInVm({ ...BASE_FACTS, cost: notVerModel, overview: nvCompact }, 'ovFiguresPanel()')
      .result,
  );
  const nvFromCompact = textOf(
    renderInVm({ ...BASE_FACTS, cost: null, overview: nvCompact }, 'ovFiguresPanel()').result,
  );
  assert.equal(nvFromCompact, nvFromFull);
  assert.match(nvFromFull, /0 of 1 landed/u);
  assert.match(nvFromFull, /1 landed without proof/u);
  assert.match(nvFromFull, /1 earlier before 1\.6\.0/u);

  // 3. 1 earlier + 1 refused / 1 open (0 verified, proofsStarted: true)
  const refOpenModel = makeCostModel(
    [expensiveEarlier, cheapNew('NEW-REF', 'refused', null), cheapNew('NEW-OPEN', 'open', null)],
    true,
  );
  const roCompact = overviewSummary(refOpenModel);
  assert.ok(roCompact);
  assert.equal(roCompact.previous, false);
  assert.equal(roCompact.refused, 1);
  assert.equal(roCompact.open, 1);
  assert.equal(roCompact.oldCount, 1);
  assert.equal(
    textOf(
      renderInVm({ ...BASE_FACTS, cost: null, overview: roCompact }, 'ovFiguresPanel()').result,
    ),
    textOf(
      renderInVm({ ...BASE_FACTS, cost: refOpenModel, overview: roCompact }, 'ovFiguresPanel()')
        .result,
    ),
  );

  // 4. Valid counterpart A: project with nothing but earlier deliveries keeps the earlier-rule view unchanged
  const pureEarlierModel = makeCostModel([expensiveEarlier], true);
  const peCompact = overviewSummary(pureEarlierModel);
  assert.ok(peCompact);
  assert.equal(peCompact.previous, true);
  assert.equal(peCompact.verified, 1);
  assert.equal(peCompact.landed, 1);
  assert.equal(peCompact.oldCount, 1);
  const peOverview = textOf(
    renderInVm({ ...BASE_FACTS, cost: pureEarlierModel, overview: peCompact }, 'ovFiguresPanel()')
      .result,
  );
  assert.match(peOverview, /Changes with passed checks/u);
  assert.match(peOverview, /1 of 1 landed/u);
  assert.match(peOverview, /earlier rule before 1\.6\.0/u);

  // 5. Valid counterpart B: pre-1.6.0 repo (proofsStarted: false) with earlier + not_verified keeps legacy view unchanged
  const legacyModel = makeCostModel([expensiveEarlier, cheapNew('OLD-NV', 'not_verified')], false);
  const legCompact = overviewSummary(legacyModel);
  assert.ok(legCompact);
  assert.equal(legCompact.previous, true);
  assert.equal(legCompact.verified, 1);
  assert.equal(legCompact.landed, 2);
  assert.equal(legCompact.oldCount, 1);
  assert.equal(
    textOf(
      renderInVm({ ...BASE_FACTS, cost: null, overview: legCompact }, 'ovFiguresPanel()').result,
    ),
    textOf(
      renderInVm({ ...BASE_FACTS, cost: legacyModel, overview: legCompact }, 'ovFiguresPanel()')
        .result,
    ),
  );
});

test('Needs you flags unresolved red merged changes and clears once a later landing passes tests', () => {
  const redMerged = (id: string, pullRequest: number | null, landedAt: string) =>
    makeOutcome({
      id,
      pullRequest,
      state: 'not_verified',
      reasons: ['verification_not_green', 'review_missing'],
      reviewsKept: false,
      landedAt,
      evidence: {
        verification: [
          {
            status: 'failed',
            complete: true,
            gateValid: false,
            run: 'a'.repeat(64),
            commit: 'b'.repeat(40),
            tree: 'c'.repeat(40),
            at: landedAt,
          },
        ],
        reviews: [],
        gate: [],
        merges: [
          {
            commit: 'b'.repeat(40),
            base: '0'.repeat(40),
            tree: 'c'.repeat(40),
            at: landedAt,
          },
        ],
      },
    });
  const greenManual = (id: string, pullRequest: number, landedAt: string) =>
    makeOutcome({
      id,
      pullRequest,
      state: 'not_verified',
      reasons: ['review_missing'],
      landedAt,
      evidence: {
        verification: [
          {
            status: 'passed',
            complete: true,
            gateValid: true,
            run: 'd'.repeat(64),
            commit: 'e'.repeat(40),
            tree: 'f'.repeat(40),
            at: landedAt,
          },
        ],
        reviews: [],
        gate: [],
        merges: [
          {
            commit: 'b'.repeat(40),
            base: '0'.repeat(40),
            tree: 'c'.repeat(40),
            at: landedAt,
          },
        ],
      },
    });

  // 1. Single merged red change (#2) replaces "Nothing needs you right now." identically in full & compact views.
  const oneRed = makeCostModel([
    makeOutcome({ id: '1', pullRequest: 1, landedAt: '2027-01-02T14:58:00.000Z' }),
    redMerged('2', 2, '2027-01-02T15:00:00.000Z'),
  ]);
  const oneCompact = overviewSummary(oneRed);
  assert.deepEqual(oneCompact?.redLanded, [{ id: '2', pullRequest: 2 }]);
  const fullCard = renderInVm(
    { ...BASE_FACTS, cost: oneRed, overview: oneCompact },
    'ovNeedsYouCard(null)',
  ).result;
  const compactCard = renderInVm(
    { ...BASE_FACTS, cost: null, overview: oneCompact },
    'ovNeedsYouCard(null)',
  ).result;
  assert.equal(textOf(compactCard), textOf(fullCard));
  assert.doesNotMatch(textOf(fullCard), /Nothing needs you right now/u);
  assert.match(textOf(fullCard), /CHECK · verification_not_green/u);
  assert.match(textOf(fullCard), /#2 landed with failed tests\./u);
  assert.match(textOf(fullCard), /temrax verify check/u);
  const oneLinks = findAll(fullCard, (n) => n.tag === 'a');
  assert.equal(oneLinks.at(-1)?.attrs.href, '#/cost/outcome/2');
  assert.equal(textOf(oneLinks.at(-1)!), 'Inspect #2');

  // 2. Later unverified merge, doc-only merge, or same-second green tie do NOT clear #2.
  const stillRed = makeCostModel([
    redMerged('2', 2, '2027-01-02T15:00:00.000Z'),
    makeOutcome({
      id: '3',
      pullRequest: 3,
      state: 'not_verified',
      reasons: ['verification_missing', 'review_missing'],
      landedAt: '2027-01-02T15:05:00.000Z',
    }),
    makeOutcome({
      id: '4',
      pullRequest: 4,
      state: 'verified',
      level: 'no test',
      landedAt: '2027-01-02T15:06:00.000Z',
    }),
    makeOutcome({
      id: '5',
      pullRequest: 5,
      state: 'verified',
      landedAt: '2027-01-02T15:00:00.000Z',
    }),
  ]);
  assert.deepEqual(overviewSummary(stillRed)?.redLanded, [{ id: '2', pullRequest: 2 }]);

  // 3. Strictly later landed change with passing tests clears Needs you (both verified and manual green merge).
  for (const repair of [
    makeOutcome({
      id: '3',
      pullRequest: 3,
      state: 'verified',
      landedAt: '2027-01-02T15:05:00.000Z',
    }),
    greenManual('3', 3, '2027-01-02T15:05:00.000Z'),
  ]) {
    const healed = makeCostModel([redMerged('2', 2, '2027-01-02T15:00:00.000Z'), repair]);
    const healedCompact = overviewSummary(healed);
    assert.deepEqual(healedCompact?.redLanded, []);
    const healedText = textOf(
      renderInVm({ ...BASE_FACTS, cost: healed, overview: healedCompact }, 'ovNeedsYouCard(null)')
        .result,
    );
    assert.match(healedText, /Nothing needs you right now\./u);
    assert.doesNotMatch(healedText, /verification_not_green/u);
  }

  // 4. Multiple unresolved red merges list newest first and link to not_verified filter; newer red after repair shows only the new one.
  const twoRed = makeCostModel([
    redMerged('2', 2, '2027-01-02T15:00:00.000Z'),
    redMerged('3', 3, '2027-01-02T15:02:00.000Z'),
  ]);
  const twoCompact = overviewSummary(twoRed);
  assert.deepEqual(twoCompact?.redLanded, [
    { id: '3', pullRequest: 3 },
    { id: '2', pullRequest: 2 },
  ]);
  const twoCard = renderInVm(
    { ...BASE_FACTS, cost: twoRed, overview: twoCompact },
    'ovNeedsYouCard(null)',
  ).result;
  assert.match(textOf(twoCard), /2 changes landed with failed tests \(#3, #2\)\./u);
  assert.equal(
    findAll(twoCard, (n) => n.tag === 'a').at(-1)?.attrs.href,
    '#/cost?result=not_verified',
  );

  const redAfterGreen = makeCostModel([
    redMerged('2', 2, '2027-01-02T15:00:00.000Z'),
    makeOutcome({
      id: '3',
      pullRequest: 3,
      state: 'verified',
      landedAt: '2027-01-02T15:05:00.000Z',
    }),
    redMerged('4', 4, '2027-01-02T15:10:00.000Z'),
  ]);
  assert.deepEqual(overviewSummary(redAfterGreen)?.redLanded, [{ id: '4', pullRequest: 4 }]);

  // 5. Unmerged refused delivery with red tests does NOT trigger redLanded.
  const onlyRefused = makeCostModel([
    makeOutcome({
      id: '9',
      pullRequest: 9,
      state: 'refused',
      reasons: ['red_evidence'],
      landedAt: null,
      refusedAt: '2027-01-02T15:00:00.000Z',
    }),
  ]);
  assert.deepEqual(overviewSummary(onlyRefused)?.redLanded, []);

  // 6. Detail card on #2 gives a concrete next step for verification_not_green and hides --router-results when no review role is configured,
  //    while keeping --router-results when a review role exists in the matrix.
  const verifyOnlyDetail = textOf(
    renderInVm({ ...BASE_FACTS, cost: oneRed, overview: oneCompact }, 'checksOf(COST.outcomes[1])')
      .result,
  );
  assert.match(verifyOnlyDetail, /Tests failed before merge\. Run temrax verify check/u);
  assert.doesNotMatch(verifyOnlyDetail, /Was it reviewed\?|--router-results/u);

  const withReviewMatrix: CostModel = {
    ...oneRed,
    matrix: [...oneRed.matrix, { role: 'review', name: 'review' }],
  };
  const reviewedProjectDetail = textOf(
    renderInVm(
      { ...BASE_FACTS, cost: withReviewMatrix, overview: overviewSummary(withReviewMatrix) },
      'checksOf(COST.outcomes[1])',
    ).result,
  );
  assert.match(reviewedProjectDetail, /Tests failed before merge\. Run temrax verify check/u);
  assert.match(reviewedProjectDetail, /Was it reviewed\?.*--router-results/u);

  const keptReviewModel = makeCostModel([
    { ...redMerged('2', 2, '2027-01-02T15:00:00.000Z'), reviewsKept: true },
  ]);
  const keptReviewDetail = textOf(
    renderInVm(
      { ...BASE_FACTS, cost: keptReviewModel, overview: overviewSummary(keptReviewModel) },
      'checksOf(COST.outcomes[0])',
    ).result,
  );
  assert.match(keptReviewDetail, /Was it reviewed\?.*--router-results/u);
});
