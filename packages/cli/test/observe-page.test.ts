import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { resolveConfig } from '@temrax/core/config';
import {
  analyze,
  buildReport,
  journalLines,
  mergedWithRouterApprovalPredicate,
  type UsageMeasurement,
} from '@temrax/observer';
import { bundledCatalog } from '@temrax/pricing';
import { readObserverEvent, type ObserverEvent } from '@temrax/schema/observer-event';
import { costModel, type CostModel } from '../src/ui/cost-model.ts';
import { readClients, type JournalView } from '../src/observe.ts';

const now = '2026-01-20T12:00:00Z';
const call = (at: string | null, model = 'claude-haiku-5-5', delivery?: string) => ({
  at,
  model,
  delivery,
});

function landing(pullRequest: number, mergedAt: string) {
  const delivery = String(pullRequest);
  const commit = delivery.repeat(40);
  return { delivery, merges: [{ delivery, commit, tree: 'a'.repeat(40), mergedAt, pullRequest }] };
}

function view(
  calls: ReturnType<typeof call>[],
  deliveries: JournalView['deliveries'] = [],
): JournalView {
  const events = calls.map<ObserverEvent>(({ at, model, delivery }, index) => ({
    schemaVersion: 1,
    kind: 'usage',
    eventId: String(index).padStart(64, '0'),
    occurredAt: at,
    observedAt: now,
    stream: 'operational',
    source: { adapter: 'claude-transcript', adapterVersion: 1, formatVersion: '1' },
    context: delivery ? { delivery } : {},
    payload: {
      provider: 'anthropic',
      model,
      billing: null,
      tokens: { input: 0, cachedInput: 0, cacheWrite: 0, output: 800_000, reasoning: null },
    },
  }));
  const { lines, refused } = journalLines(null, events, now, false);
  assert.equal(refused, 0);
  const measurements = new Map<string, UsageMeasurement>();
  const analysis = analyze(
    {
      journalLines: lines,
      attribution: { attributed: [] },
      deliveries,
      predicate: mergedWithRouterApprovalPredicate,
      catalog: bundledCatalog,
      expectedSources: ['claude-transcript'],
    },
    measurements,
  );
  const report = buildReport({
    analysis,
    journalLines: lines,
    stream: 'operational',
    otherStreamEntries: 0,
    observedAt: now,
    run: null,
  });
  return {
    ...{ analysis, report, measurements, lines, deliveries },
    config: resolveConfig(),
    decisions: [],
    refused: [],
    runs: null,
    unfetched: 0,
    headless: new Set(),
    unnamed: [],
  };
}

const scripts = ['parts', 'figures', 'outcomes', 'detail', 'cost']
  .map((name) => readFileSync(new URL(`../src/ui/page/${name}.js`, import.meta.url), 'utf8'))
  .join('\n');

function evaluate<T>(cost: CostModel, expression: string): T {
  const data = {
    generatedAt: now,
    project: { github: 'toy/example' },
    journal: { state: 'collected' },
    cost,
  };
  const document = {
    getElementById: () => ({ textContent: JSON.stringify(data) }),
    createElement: () => ({
      textContent: '',
      classList: { add() {} },
      addEventListener() {},
      setAttribute() {},
      append(...children: (string | { textContent: string })[]) {
        for (const child of children)
          this.textContent += typeof child === 'string' ? child : child.textContent;
      },
    }),
  };
  return runInNewContext(`${scripts}\n${expression}`, { document, URLSearchParams });
}

const page = (cost: CostModel, expression = 'drawArea(AREAS[0], [], new URLSearchParams())') =>
  evaluate<string>(
    cost,
    `[${expression}].flat(Infinity).map(piece => piece?.textContent).join(' ')`,
  );

test('spending before the first delivery', () => {
  const empty = page(costModel(view([])));
  assert.match(empty, /No verified outcome yet/u);
  assert.doesNotMatch(empty, /USD/u);
  const model = costModel(view([call(now)]));
  const shown = page(model);
  assert.equal(evaluate(model, 'figuresOf(COST).lost.sure'), true);
  assert.match(shown, /0\.40 USD/u);
  assert.match(shown, /work that belongs to no outcome/u);
  assert.match(shown, /temrax deliver/u);
});

test('unpriced models in unassigned spending', () => {
  const old = call(now, 'retired-model');
  const mixed = costModel(view([call(now), old]));
  const figures = evaluate<Record<'lost' | 'unbound', { sure: boolean }>>(mixed, 'figuresOf(COST)');
  assert.equal(figures.lost.sure, false);
  assert.equal(figures.unbound.sure, false);
  const shown = page(mixed);
  assert.match(shown, /0\.40 USD recorded/u);
  assert.match(shown, /no list price.*retired-model/iu);
  assert.doesNotMatch(shown, /claude-haiku/u);
  const unknown = page(costModel(view([old])));
  assert.match(unknown, /unknown.*retired-model/iu);
  assert.doesNotMatch(unknown, /0\.00 USD/u);
  const landed = costModel(view([call(now), old, call(now, undefined, '1')], [landing(1, now)]));
  assert.match(
    page(landed, 'keyFigures(figuresOf(COST), COST)'),
    /0\.80 USD recorded.*retired-model/iu,
  );
});

test('one cutoff for outcomes and unassigned calls', () => {
  for (const period of [7, 30, 90]) {
    const cutoff = Date.parse(now) - period * 86_400_000;
    const before = new Date(cutoff - 1).toISOString();
    const at = new Date(cutoff).toISOString();
    const model = costModel(
      view(
        [
          call(before),
          call(at),
          call(null),
          call(before, undefined, '1'),
          call(at, undefined, '2'),
        ],
        [landing(1, before), landing(2, at)],
      ),
    );
    const shown = `select(COST, {...FILTERS, period: '${period}'}, Date.parse(DATA.generatedAt))`;
    assert.equal(evaluate(model, `${shown}.outcomes.map(item => item.id).join()`), '2');
    assert.equal(evaluate(model, `money(figuresOf(${shown}).unbound)`), '0.40');
    assert.equal(evaluate(model, 'money(figuresOf(COST).unbound)'), '1.20');
  }
});

test('first manual merge after setup', () => {
  const setup = { setUpAt: '2026-01-13T12:00:00Z', since: '2026-01-12T12:00:00Z' };
  const history = view([], [landing(1, '2026-01-13T10:00:00Z'), landing(2, now)]);
  const project = { ...history, headless: new Set([1, 2]) };
  const undated = costModel(project);
  assert.equal(undated.outcomes.length, 0);
  assert.match(page(undated, 'firstSteps()'), /check.*setup date/iu);
  const model = costModel({ ...project, setup, leftOut: false });
  assert.deepEqual(
    model.outcomes.map((item) => item.id),
    ['2'],
  );
  assert.equal(model.setup, null);
  assert.deepEqual(costModel({ ...project, setup, leftOut: true }).setup, setup);
  assert.equal(model.earlier, 1);
  assert.equal(model.outcomes[0]!.state, 'not_verified');
  const help = page(model, 'fetchHead(COST.outcomes[0])');
  assert.match(help, /git fetch origin "refs\/pull\/2\/head\*:refs\/pull\/2\/head\*"/u);
  assert.doesNotMatch(help, /refs\/pull\/1/u);
});

test('Claude and Codex use the closest worktree', (t) => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-sessions-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const main = join(home, 'project');
  const nested = join(main, 'change');
  const claudeProjects = join(home, 'projects');
  const codex = join(home, 'rollouts');
  mkdirSync(codex);
  const folders = [main, join(main, 'src'), join(nested, 'src', 'lib'), main + '-other'];
  for (const [index, folder] of folders.entries()) {
    const record = (file: string) =>
      readFileSync(new URL(`../../telemetry/test/fixtures/${file}`, import.meta.url), 'utf8')
        .replaceAll('"/work/example-project"', JSON.stringify(folder))
        .replaceAll('example-session-1', `example-session-${index}`)
        .replaceAll('example-thread-1', `example-thread-${index}`);
    const project = join(claudeProjects, folder.replace(/[^A-Za-z0-9]/gu, '-'));
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, `session-${index}.jsonl`),
      record('claude-transcript-2.1.334.jsonl'),
    );
    writeFileSync(join(codex, `rollout-${index}.jsonl`), record('codex-rollout-0.171.0.jsonl'));
  }
  const collected: Parameters<typeof readClients>[4] = {
    oldestUnstored: null,
    lines: [],
    workResults: new Map(),
    sessions: [],
    filePlaces: [],
    workers: new Set(),
    helpers: new Map(),
    tallies: new Map(),
    open: [],
    openRuns: [],
    leftOut: false,
  };
  readClients(
    { home, platform: process.platform },
    { claudeProjects, codexFolders: [codex], projectFolders: [], antigravityConversations: [] },
    [main, nested],
    new Set(),
    collected,
    { stream: 'operational', observedAt: now, readable: new Set() },
    { get: () => undefined, set() {}, keep() {} },
    -Infinity,
    () => {},
  );
  for (const source of ['claude-transcript', 'codex-rollout']) {
    const tally = collected.tallies.get(source)!;
    assert.deepEqual([tally.read, tally.refused], [3, 0], source);
  }
  const calls = collected.lines.filter((line) => readObserverEvent(line).kind === 'usage');
  assert.equal(calls.length, 12);
  assert.deepEqual(collected.sessions.map(({ worktree }) => worktree).sort(), [
    main,
    main,
    main,
    main,
    nested,
    nested,
  ]);
});
