import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import type { CostModel, Outcome } from '../src/ui/cost-model.ts';

type WorkLine = Outcome['work'][number];

interface FakeNode {
  tag: string;
  attrs: Record<string, string>;
  children: (FakeNode | string)[];
  style: { setProperty(): void };
  classList: { toggle(): void; add(): void; remove(): void };
  dataset: Record<string, string>;
  setAttribute(name: string, value: string): void;
  addEventListener(): void;
  contains(): boolean;
  querySelector(): FakeNode;
  replaceChildren(...items: (FakeNode | string | null | undefined)[]): void;
  append(...items: (FakeNode | string | null | undefined)[]): void;
  readonly textContent: string;
}

function makeNode(tag = 'div'): FakeNode {
  const attrs: Record<string, string> = {};
  const children: (FakeNode | string)[] = [];
  const node: FakeNode = {
    tag,
    attrs,
    children,
    style: { setProperty() {} },
    classList: { toggle() {}, add() {}, remove() {} },
    dataset: {},
    setAttribute(name: string, value: string) {
      attrs[name] = value;
    },
    addEventListener() {},
    contains() {
      return false;
    },
    querySelector() {
      return node;
    },
    replaceChildren(...items: (FakeNode | string | null | undefined)[]) {
      children.length = 0;
      node.append(...items);
    },
    append(...items: (FakeNode | string | null | undefined)[]) {
      for (const item of items) if (item !== null && item !== undefined) children.push(item);
    },
    get textContent(): string {
      return children
        .map((child) => (typeof child === 'string' ? child : child.textContent))
        .join('');
    },
  };
  return node;
}

const pageDir = new URL('../src/ui/page/', import.meta.url);
const pageScript = (name: string) => readFileSync(new URL(name, pageDir), 'utf8');

function renderWithModel(cost: CostModel, expr: string): string {
  const data = {
    project: 'toy-project',
    generatedAt: '2030-01-02T12:00:00Z',
    stream: 'operational',
    journal: { state: 'ok', code: null, message: null },
    cost,
    notes: [],
  };
  const fakeDocument = {
    activeElement: null,
    getElementById: (id: string) =>
      id === 'data' ? { textContent: JSON.stringify(data) } : makeNode(),
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
  };
  const nodes: (FakeNode | null)[] = runInNewContext(
    [
      pageScript('parts.js'),
      pageScript('figures.js'),
      pageScript('outcomes.js'),
      pageScript('detail.js'),
      pageScript('cost.js'),
      pageScript('performance.js'),
      `[${expr}].flat(Infinity)`,
    ].join('\n'),
    {
      document: fakeDocument,
      history: { replaceState() {} },
      showAreas() {},
      URLSearchParams,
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
    },
  );
  return nodes.map((node) => (node ? node.textContent : '')).join('\n');
}

function workLine(overrides: Partial<WorkLine> = {}): WorkLine {
  return {
    role: 'implementer',
    name: null,
    model: 'claude-opus-5-6',
    effort: null,
    client: 'claude-code',
    caller: null,
    runs: 1,
    priced: 1,
    timed: 0,
    seconds: null,
    from: '2030-01-02T04:02:00Z',
    to: '2030-01-02T04:02:00Z',
    paidBy: ['subscription'],
    billed: 1,
    switched: 0,
    tokens: { input: 1000, cached: 0, output: 200, open: 0 },
    cost: {
      valued: 1,
      min: '500000000',
      max: '500000000',
      upper: 0,
      lower: 0,
      interval: false,
      gaps: {},
    },
    ...overrides,
  };
}

function outcome(overrides: Partial<Outcome> = {}): Outcome {
  return {
    id: '5',
    pullRequest: 5,
    state: 'verified',
    level: 'tests',
    queued: false,
    direct: false,
    reasons: [],
    landedAt: '2030-01-02T04:10:00.000Z',
    refusedAt: null,
    lastUsageAt: '2030-01-02T04:02:00Z',
    cost: {
      valued: 1,
      min: '500000000',
      max: '500000000',
      upper: 0,
      lower: 0,
      interval: false,
      gaps: {},
    },
    work: [workLine()],
    absence: {
      qa: 'unused',
      review: 'unused',
      other: 'unused',
      advisor: 'unused',
      helper: 'unused',
    },
    reviewsKept: true,
    notYet: [],
    demanded: [],
    implementer: { model: 'claude-opus-5-6', effort: null },
    startToLandedSeconds: 480,
    secondsByPhase: {},
    secondsWaited: {},
    sessionSeconds: { implementer: 420 },
    findings: null,
    spans: {},
    complete: true,
    begunBefore: false,
    headless: false,
    missing: {},
    evidence: { verification: [], reviews: [], gate: [], merges: [] },
    ...overrides,
  };
}

function modelOf(outcomes: Outcome[]): CostModel {
  return {
    proofsStarted: true,
    earlier: 0,
    startKnown: true,
    setup: null,
    outcomes,
    unbound: [],
    current: [],
    matrix: [
      { role: 'architect', name: null },
      { role: 'implementer', name: null },
      { role: 'advisor', name: null },
      { role: 'helper', name: null },
      { role: 'review', name: null },
    ],
    changes: [],
    directCommits: 0,
    unfetched: 0,
    undecidableSharedUsage: 0,
    unnamed: false,
  };
}

test('performance detail distinguishes missing session duration when timestamps are present from truly untimed sessions', () => {
  const withMoments = outcome({
    id: '5',
    sessionSeconds: {},
    work: [workLine({ from: '2030-01-02T04:02:00Z', to: '2030-01-02T04:02:00Z' })],
  });
  const textWithMoments = renderWithModel(
    modelOf([withMoments]),
    'performanceInside(COST.outcomes[0])',
  );
  assert.match(
    textWithMoments,
    /The session recorded timestamps, but no working duration of its turns\./u,
  );
  assert.doesNotMatch(textWithMoments, /No start and end of the work is recorded/u);

  // Valid counterpart: session that truly has no timestamps still says so.
  const withoutMoments = outcome({
    id: '6',
    sessionSeconds: {},
    work: [workLine({ from: null, to: null })],
  });
  const textWithoutMoments = renderWithModel(
    modelOf([withoutMoments]),
    'performanceInside(COST.outcomes[0])',
  );
  assert.match(
    textWithoutMoments,
    /No start and end of the work is recorded\. Its session file was not found here or holds no times\./u,
  );
  assert.doesNotMatch(textWithoutMoments, /The session recorded timestamps/u);

  // Valid counterpart 2: session with recorded working duration shows neither missing-time sentence.
  const timed = outcome({ id: '7', sessionSeconds: { implementer: 420 } });
  const textTimed = renderWithModel(modelOf([timed]), 'performanceInside(COST.outcomes[0])');
  assert.doesNotMatch(textTimed, /No start and end of the work is recorded/u);
  assert.doesNotMatch(textTimed, /The session recorded timestamps/u);
});

test('unverified setup row with a timed landing says no verified outcomes instead of none recorded', () => {
  const proofOpen = outcome({
    id: '8',
    pullRequest: 8,
    state: 'proof_open',
    level: null,
    startToLandedSeconds: 240,
  });
  const costSetupText = renderWithModel(
    modelOf([proofOpen]),
    'setupPanel({ outcomes: COST.outcomes, unbound: [], proofsStarted: true })',
  );
  assert.match(costSetupText, /no verified outcomes/u);
  assert.doesNotMatch(costSetupText, /none recorded/u);

  const perfSpeedText = renderWithModel(modelOf([proofOpen]), 'speedPanel(COST.outcomes)');
  assert.match(perfSpeedText, /no verified outcomes/u);
  assert.doesNotMatch(perfSpeedText, /none recorded/u);

  // Valid counterpart: an outcome with no landing time still uses none recorded, and a verified untimed row says 0 of 1 timed.
  const untimedVerified = outcome({
    id: '9',
    pullRequest: 9,
    state: 'verified',
    level: 'tests',
    startToLandedSeconds: null,
  });
  const untimedVerifiedSpeed = renderWithModel(
    modelOf([untimedVerified]),
    'speedPanel(COST.outcomes)',
  );
  assert.match(untimedVerifiedSpeed, /0 of 1 timed/u);
  const perfRowText = renderWithModel(
    modelOf([proofOpen, untimedVerified]),
    'drawArea(AREAS[1], [], new URLSearchParams())',
  );
  assert.match(perfRowText, /4 min/u);
  assert.match(perfRowText, /none recorded/u);
});

test('shares qualify as recorded cost only when unpriced or incomplete cost exists, and omit the note when complete', () => {
  const unpriced = outcome({
    id: '10',
    cost: {
      valued: 1,
      min: '500000000',
      max: '500000000',
      upper: 0,
      lower: 0,
      interval: false,
      gaps: { 'cost/unpriced_model': 1 },
    },
    work: [
      workLine({ model: 'claude-opus-5-6', priced: 1 }),
      workLine({ model: 'custom-unpriced-9', priced: 0, cost: null }),
    ],
  });
  const detailText = renderWithModel(modelOf([unpriced]), 'costInside(COST.outcomes[0])');
  assert.match(detailText, /Shares are of the recorded cost only\./u);

  const rolePanelText = renderWithModel(
    modelOf([unpriced]),
    'rolePanel({ outcomes: COST.outcomes })',
  );
  assert.match(rolePanelText, /Shares are of the recorded cost only\./u);

  // Valid counterpart: completely measured outcome omits the recorded-cost-only caveat.
  const complete = outcome({ id: '11' });
  const completeDetailText = renderWithModel(modelOf([complete]), 'costInside(COST.outcomes[0])');
  assert.doesNotMatch(completeDetailText, /Shares are of the recorded cost only\./u);

  const completeRolePanel = renderWithModel(
    modelOf([complete]),
    'rolePanel({ outcomes: COST.outcomes })',
  );
  assert.doesNotMatch(completeRolePanel, /Shares are of the recorded cost only\./u);
});

test('unconfirmed absent reviewer says not recorded whether reviewer ran while a ran or demanded unpriced reviewer keeps no cost recorded for reviewer', () => {
  const earlierUnreviewed = outcome({
    id: '4',
    state: 'verified',
    absence: {
      qa: 'unused',
      review: 'earlier',
      other: 'unused',
      advisor: 'unused',
      helper: 'unused',
    },
    reviewsKept: false,
    demanded: [],
  });
  const refusedOpen = outcome({
    id: '11',
    state: 'refused',
    level: null,
    landedAt: null,
    refusedAt: '2030-01-02T10:05:00Z',
    startToLandedSeconds: null,
    absence: { qa: 'unused', review: 'open', other: 'unused', advisor: 'unused', helper: 'unused' },
    reviewsKept: false,
    demanded: [],
  });

  for (const item of [earlierUnreviewed, refusedOpen]) {
    const tableText = renderWithModel(
      modelOf([item]),
      'drawArea(AREAS[0], [], new URLSearchParams())',
    );
    assert.match(tableText, /not recorded whether reviewer ran/u);
    assert.doesNotMatch(tableText, /no cost recorded for reviewer/u);

    const detailText = renderWithModel(modelOf([item]), 'costInside(COST.outcomes[0])');
    assert.match(detailText, /reviewer use not recorded/u);
    assert.doesNotMatch(detailText, /without reviewer/u);
  }

  // Valid counterpart 1: reviewer actually ran without a price.
  const ranUnpriced = outcome({
    id: '12',
    work: [
      workLine(),
      workLine({
        role: 'review',
        model: 'custom-unpriced-9',
        client: 'router',
        priced: 0,
        cost: null,
      }),
    ],
  });
  const ranTable = renderWithModel(
    modelOf([ranUnpriced]),
    'drawArea(AREAS[0], [], new URLSearchParams())',
  );
  assert.match(ranTable, /no cost recorded for reviewer/u);
  const ranDetail = renderWithModel(modelOf([ranUnpriced]), 'costInside(COST.outcomes[0])');
  assert.match(ranDetail, /without reviewer/u);

  // Valid counterpart 2: gate demanded a reviewer and none was recorded.
  const demanded = outcome({
    id: '13',
    demanded: [{ role: 'review', name: 'review' }],
  });
  const demandedTable = renderWithModel(
    modelOf([demanded]),
    'drawArea(AREAS[0], [], new URLSearchParams())',
  );
  assert.match(demandedTable, /no cost recorded for reviewer/u);
  const demandedDetail = renderWithModel(modelOf([demanded]), 'costInside(COST.outcomes[0])');
  assert.match(demandedDetail, /without reviewer/u);
});

test('Claude Code missing paid-by explanation names what the work was paid by', () => {
  const unpaidClaude = outcome({
    id: '5',
    work: [workLine({ client: 'claude-code', paidBy: [], billed: 0 })],
  });
  const unpaidText = renderWithModel(modelOf([unpaidClaude]), 'costInside(COST.outcomes[0])');
  assert.match(
    unpaidText,
    /The session file does not say what the work was paid by\. Older versions of Claude Code do not write it, and no version writes it for a helper\./u,
  );
  assert.doesNotMatch(unpaidText, /The session file does not say it\./u);

  // Valid counterpart: known paidBy omits the unpaid reason.
  const paidClaude = outcome({
    id: '6',
    work: [workLine({ client: 'claude-code', paidBy: ['subscription'], billed: 1 })],
  });
  const paidText = renderWithModel(modelOf([paidClaude]), 'costInside(COST.outcomes[0])');
  assert.match(paidText, /subscription/u);
  assert.doesNotMatch(paidText, /The session file does not say/u);
});
