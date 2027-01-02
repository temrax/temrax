// Full-pipeline tests for V1.561 (journalLines -> analyze(defaultPredicate) -> buildReport ->
// costModel -> overviewSummary -> Overview Needs you & Cost detail). All data is invented.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { resolveConfig } from '@temrax/core/config';
import {
  analyze,
  buildReport,
  defaultPredicate,
  journalLines,
  type SetupDay,
  type UsageMeasurement,
} from '@temrax/observer';
import { bundledCatalog } from '@temrax/pricing';
import type { ObserverEvent } from '@temrax/schema/observer-event';
import type { JournalView } from '../src/observe.ts';
import { costModel, type CostModel } from '../src/ui/cost-model.ts';
import { overviewSummary } from '../src/ui/overview-model.ts';
import { renderPage, type PageData } from '../src/ui/page.ts';
import { dataOf } from './support/page.ts';

const OBSERVED = '2027-01-02T02:00:00.000Z';
const PAGE_DIR = new URL('../src/ui/page/', import.meta.url);
const readPage = (name: string) => readFileSync(new URL(name, PAGE_DIR), 'utf8');

interface FakeNode {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly children: (FakeNode | string)[];
  readonly classList: { add(...names: string[]): void };
  readonly style: { setProperty(name: string, value: string): void };
  textContent: string;
  append(...items: (FakeNode | string)[]): void;
  setAttribute(name: string, value: string): void;
  addEventListener(): void;
  replaceChildren(...items: (FakeNode | string)[]): void;
  querySelector(): null;
  contains(): false;
}

function makeNode(tag: string): FakeNode {
  const attrs: Record<string, string> = {};
  const children: (FakeNode | string)[] = [];
  return {
    tag,
    attrs,
    children,
    classList: { add() {} },
    style: { setProperty() {} },
    append(...items) {
      children.push(...items);
    },
    setAttribute(name, value) {
      attrs[name] = String(value);
    },
    addEventListener() {},
    replaceChildren(...items) {
      children.length = 0;
      children.push(...items);
    },
    querySelector: () => null,
    contains: () => false,
    get textContent(): string {
      return children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
    },
    set textContent(value: string) {
      children.length = 0;
      children.push(value);
    },
  };
}

function textOf(node: unknown): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('\n');
  return (node as FakeNode).textContent;
}

function render(cost: CostModel, expr: string, compact = false) {
  const data: PageData = {
    format: 'temrax-ui/1',
    generatedAt: OBSERVED,
    project: { name: 'toy/repo', github: 'toy/repo' },
    journal: { state: 'collected', code: null, message: null, lastCollection: OBSERVED },
    cost: compact ? null : cost,
    overview: overviewSummary(cost),
    agents: null,
  };
  const json = dataOf(renderPage(data));
  const dataEl = makeNode('script');
  dataEl.textContent = JSON.stringify(json);
  const fakeDocument = {
    getElementById: (id: string) => (id === 'data' ? dataEl : makeNode('div')),
    createElement: (tag: string) => makeNode(tag),
    createElementNS: (_ns: string, tag: string) => makeNode(tag),
  };
  const scripts = ['parts.js', 'figures.js', 'outcomes.js', 'detail.js', 'overview.js']
    .map(readPage)
    .join('\n');
  return textOf(
    runInNewContext(`${scripts}\nfunction show() {}\n(${expr})`, {
      document: fakeDocument,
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
    }),
  );
}

let seq = 1;
const hex = (ch: string, len: number) => ch.repeat(len);

function verifyEvent(opts: {
  delivery: string;
  occurredAt: string | null;
  status: 'passed' | 'failed' | 'blocked';
  complete?: boolean;
  gateValid?: boolean | null;
  mode?: 'observing' | 'required' | null;
  candidate: string;
  tree: string;
}): ObserverEvent {
  const id = String(seq++).padStart(64, '0');
  const run = String(seq++).padStart(64, 'a');
  return {
    schemaVersion: 2,
    kind: 'verification_outcome',
    eventId: id,
    occurredAt: opts.occurredAt,
    observedAt: OBSERVED,
    stream: 'operational',
    source: {
      adapter: 'verify-result',
      adapterVersion: 3,
      formatVersion: '1',
      clientVersion: null,
    },
    context: { delivery: opts.delivery, client: 'verify' },
    payload: {
      run,
      status: opts.status,
      complete: opts.complete ?? true,
      gateValid: opts.gateValid === undefined ? opts.status === 'passed' : opts.gateValid,
      candidate: opts.candidate,
      mode:
        opts.mode === undefined ? (opts.gateValid === null ? 'observing' : 'required') : opts.mode,
      base: hex('0', 40),
      tree: opts.tree,
    },
  };
}

function mergeOf(pullRequest: number, mergedAt: string, commitHex: string, treeHex: string) {
  const delivery = String(pullRequest);
  return {
    delivery,
    merges: [
      {
        delivery,
        commit: commitHex,
        tree: treeHex,
        mergedAt,
        pullRequest,
      },
    ],
  };
}

function buildModel(
  events: readonly ObserverEvent[],
  deliveries: JournalView['deliveries'],
  extra: { readonly setup?: SetupDay; readonly leftOut?: boolean } = {},
): CostModel {
  const { lines, refused } = journalLines(null, events, OBSERVED, false);
  assert.equal(refused, 0);
  const measurements = new Map<string, UsageMeasurement>();
  const analysis = analyze(
    {
      journalLines: lines,
      attribution: { attributed: [] },
      deliveries,
      predicate: defaultPredicate,
      catalog: bundledCatalog,
      expectedSources: ['verify-result'],
    },
    measurements,
  );
  const report = buildReport({
    analysis,
    journalLines: lines,
    stream: 'operational',
    otherStreamEntries: 0,
    observedAt: OBSERVED,
    run: null,
  });
  return costModel({
    analysis,
    report,
    measurements,
    lines,
    deliveries,
    proofsSince: null,
    landingProofs: new Map(),
    config: resolveConfig(),
    decisions: [],
    refused: [],
    runs: null,
    unfetched: 0,
    headless: new Set(),
    unnamed: [],
    ...extra,
  });
}

test('case 1: passing run in observing mode (gateValid null) stays quiet and never claims Tests failed', () => {
  const commit = hex('1', 40);
  const tree = hex('a', 40);
  const model = buildModel(
    [
      verifyEvent({
        delivery: '2',
        occurredAt: '2027-01-02T00:59:00.000Z',
        status: 'passed',
        complete: true,
        gateValid: null,
        mode: 'observing',
        candidate: commit,
        tree,
      }),
    ],
    [mergeOf(2, '2027-01-02T01:00:00.000Z', commit, tree)],
  );
  assert.ok(model.outcomes[0]!.reasons.includes('verification_not_green'));
  assert.match(render(model, 'ovNeedsYouCard(null)'), /Nothing needs you right now\./u);
  assert.match(render(model, 'ovNeedsYouCard(null)', true), /Nothing needs you right now\./u);
  const detail = render(model, 'checksOf(COST.outcomes[0])');
  assert.match(detail, /Tests.*passed/u);
  assert.match(detail, /verification_not_green/u);
  assert.doesNotMatch(detail, /Tests failed before merge/u);
});

test('case 2: blocked run stays quiet and never claims Tests failed', () => {
  const commit = hex('2', 40);
  const tree = hex('b', 40);
  const model = buildModel(
    [
      verifyEvent({
        delivery: '2',
        occurredAt: '2027-01-02T00:59:00.000Z',
        status: 'blocked',
        complete: false,
        gateValid: false,
        mode: 'required',
        candidate: commit,
        tree,
      }),
    ],
    [mergeOf(2, '2027-01-02T01:00:00.000Z', commit, tree)],
  );
  assert.ok(model.outcomes[0]!.reasons.includes('verification_not_green'));
  assert.match(render(model, 'ovNeedsYouCard(null)'), /Nothing needs you right now\./u);
  assert.match(render(model, 'ovNeedsYouCard(null)', true), /Nothing needs you right now\./u);
  const detail = render(model, 'checksOf(COST.outcomes[0])');
  assert.match(detail, /Tests.*blocked/u);
  assert.match(detail, /verification_not_green/u);
  assert.doesNotMatch(detail, /Tests failed before merge/u);
});

test('case 3: pre-setup failed landing stays quiet (both leftOut false and true); post-setup failure names only the post-setup change', () => {
  const setup: SetupDay = {
    setUpAt: '2027-01-02T00:50:00.000Z',
    since: '2027-01-02T00:50:00.000Z',
  };
  const c2 = hex('2', 40);
  const t2 = hex('c', 40);
  const c6 = hex('6', 40);
  const t6 = hex('d', 40);
  const preEvent = verifyEvent({
    delivery: '2',
    occurredAt: '2027-01-02T00:19:00.000Z',
    status: 'failed',
    complete: true,
    gateValid: false,
    candidate: c2,
    tree: t2,
  });
  const postEvent = verifyEvent({
    delivery: '6',
    occurredAt: '2027-01-02T00:59:00.000Z',
    status: 'failed',
    complete: true,
    gateValid: false,
    candidate: c6,
    tree: t6,
  });
  const m2 = mergeOf(2, '2027-01-02T00:20:00.000Z', c2, t2);
  const m6 = mergeOf(6, '2027-01-02T01:00:00.000Z', c6, t6);

  for (const leftOut of [false, true]) {
    const onlyPre = buildModel([preEvent], [m2], { setup, leftOut });
    // History stays available in Cost, while Needs you stays quiet.
    assert.equal(onlyPre.outcomes.length, 1);
    assert.match(render(onlyPre, 'ovNeedsYouCard(null)'), /Nothing needs you right now\./u);
    assert.match(render(onlyPre, 'ovNeedsYouCard(null)', true), /Nothing needs you right now\./u);

    const preAndPost = buildModel([preEvent, postEvent], [m2, m6], { setup, leftOut });
    assert.equal(preAndPost.outcomes.length, 2);
    const fullNeeds = render(preAndPost, 'ovNeedsYouCard(null)');
    const compactNeeds = render(preAndPost, 'ovNeedsYouCard(null)', true);
    assert.equal(compactNeeds, fullNeeds);
    assert.match(fullNeeds, /#6 landed with failed tests\./u);
    assert.doesNotMatch(fullNeeds, /#2/u);
  }
});

test('case 4: different-tree, older, and post-merge failures stay quiet, and repaired detail stops asking to deliver a fix', () => {
  const c2 = hex('2', 40);
  const t2 = hex('e', 40);
  const wrongTree = hex('f', 40);
  const c3 = hex('3', 40);
  const t3 = hex('9', 40);

  // Older failed run at 00:55Z superseded by an observing pass at 00:59Z before merge at 01:00Z
  // (plus a failed run on a different tree and a failed run after the merge at 01:05Z).
  const superseded = buildModel(
    [
      verifyEvent({
        delivery: '2',
        occurredAt: '2027-01-02T00:55:00.000Z',
        status: 'failed',
        complete: true,
        gateValid: false,
        candidate: c2,
        tree: t2,
      }),
      verifyEvent({
        delivery: '2',
        occurredAt: '2027-01-02T00:59:00.000Z',
        status: 'passed',
        complete: true,
        gateValid: null,
        mode: 'observing',
        candidate: c2,
        tree: t2,
      }),
      verifyEvent({
        delivery: '2',
        occurredAt: '2027-01-02T00:59:30.000Z',
        status: 'failed',
        complete: true,
        gateValid: false,
        candidate: c2,
        tree: wrongTree,
      }),
      verifyEvent({
        delivery: '2',
        occurredAt: '2027-01-02T01:05:00.000Z',
        status: 'failed',
        complete: true,
        gateValid: false,
        candidate: c2,
        tree: t2,
      }),
    ],
    [mergeOf(2, '2027-01-02T01:00:00.000Z', c2, t2)],
  );
  assert.ok(superseded.outcomes[0]!.reasons.includes('verification_not_green'));
  assert.match(render(superseded, 'ovNeedsYouCard(null)'), /Nothing needs you right now\./u);
  assert.doesNotMatch(
    render(superseded, 'checksOf(COST.outcomes[0])'),
    /Tests failed before merge/u,
  );

  // Genuine failure on #2 followed by green repair landing on #3 -> Needs you clears AND
  // #2's historical detail does not ask to deliver a fix that has already landed.
  const repaired = buildModel(
    [
      verifyEvent({
        delivery: '2',
        occurredAt: '2027-01-02T00:59:00.000Z',
        status: 'failed',
        complete: true,
        gateValid: false,
        candidate: c2,
        tree: t2,
      }),
      verifyEvent({
        delivery: '3',
        occurredAt: '2027-01-02T01:09:00.000Z',
        status: 'passed',
        complete: true,
        gateValid: true,
        candidate: c3,
        tree: t3,
      }),
    ],
    [
      mergeOf(2, '2027-01-02T01:00:00.000Z', c2, t2),
      mergeOf(3, '2027-01-02T01:10:00.000Z', c3, t3),
    ],
  );
  assert.match(render(repaired, 'ovNeedsYouCard(null)'), /Nothing needs you right now\./u);
  const idx2 = repaired.outcomes.findIndex((o) => o.id === '2');
  const histDetail = render(repaired, `checksOf(COST.outcomes[${idx2}])`);
  assert.match(histDetail, /verification_not_green/u);
  assert.doesNotMatch(histDetail, /deliver a passing change/u);
});

test('controls: current failed run calls for action while passing retry before merge and missing evidence stay quiet', () => {
  const c2 = hex('2', 40);
  const t2 = hex('5', 40);

  // Positive control: current recorded failed run calls for action in full, compact, and detail.
  const currentFail = buildModel(
    [
      verifyEvent({
        delivery: '2',
        occurredAt: '2027-01-02T00:59:00.000Z',
        status: 'failed',
        complete: true,
        gateValid: false,
        candidate: c2,
        tree: t2,
      }),
    ],
    [mergeOf(2, '2027-01-02T01:00:00.000Z', c2, t2)],
  );
  const fullNeeds = render(currentFail, 'ovNeedsYouCard(null)');
  const compactNeeds = render(currentFail, 'ovNeedsYouCard(null)', true);
  assert.equal(compactNeeds, fullNeeds);
  assert.match(fullNeeds, /#2 landed with failed tests\./u);
  assert.match(
    render(currentFail, 'checksOf(COST.outcomes[0])'),
    /Tests failed before merge\. Run temrax verify check/u,
  );

  // Passing retry before merge stays quiet.
  const retriedPass = buildModel(
    [
      verifyEvent({
        delivery: '2',
        occurredAt: '2027-01-02T00:55:00.000Z',
        status: 'failed',
        complete: true,
        gateValid: false,
        candidate: c2,
        tree: t2,
      }),
      verifyEvent({
        delivery: '2',
        occurredAt: '2027-01-02T00:59:00.000Z',
        status: 'passed',
        complete: true,
        gateValid: true,
        candidate: c2,
        tree: t2,
      }),
    ],
    [mergeOf(2, '2027-01-02T01:00:00.000Z', c2, t2)],
  );
  assert.match(render(retriedPass, 'ovNeedsYouCard(null)'), /Nothing needs you right now\./u);
  assert.doesNotMatch(
    render(retriedPass, 'checksOf(COST.outcomes[0])'),
    /Tests failed before merge/u,
  );

  // Landing with no verification evidence stays quiet.
  const noEvidence = buildModel([], [mergeOf(2, '2027-01-02T01:00:00.000Z', c2, t2)]);
  assert.match(render(noEvidence, 'ovNeedsYouCard(null)'), /Nothing needs you right now\./u);
});
