import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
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
  type OpenLanding,
  type LandingProof,
} from '@temrax/observer';
import { bundledCatalog } from '@temrax/pricing';
import { readObserverEvent, type ObserverEvent } from '@temrax/schema/observer-event';
import { parseGovernanceRecord, type DeliveryProof } from '@temrax/schema/governance';
import { gitGovernanceStore } from '@temrax/verify';
import { gitPath } from './support/world.ts';
import { commit, countedStock, measured, stock } from './support/criteria.ts';
import { run } from '../src/cli.ts';
import { git } from './support/gate-world.ts';
import { gitHostSetup, makeFakeRemote } from './support/git-host.ts';
import { decisionText, OUTPUT, priceOf, put, sessionElsewhere } from './support/observe-outcome.ts';
import { SESSION_CANARY } from './support/observed.ts';
import { dataOf } from './support/page.ts';
import { costModel, type CostModel } from '../src/ui/cost-model.ts';
import { renderPage } from '../src/ui/page.ts';
import { directCommitsSinceFirstDelivery, readClients, type JournalView } from '../src/observe.ts';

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
    proofsSince: null,
    landingProofs: new Map(),
    config: resolveConfig(),
    decisions: [],
    refused: [],
    runs: null,
    unfetched: 0,
    headless: new Set(),
    unnamed: [],
  };
}

const scripts = ['parts', 'figures', 'outcomes', 'detail', 'cost', 'performance']
  .map((name) => readFileSync(new URL(`../src/ui/page/${name}.js`, import.meta.url), 'utf8'))
  .join('\n');

function evaluate<T>(cost: CostModel, expression: string): T {
  const data = {
    generatedAt: now,
    project: { github: 'toy/example' },
    journal: { state: 'collected' },
    cost,
  };
  const makeEl = () => ({
    textContent: '',
    value: '',
    disabled: false,
    hidden: false,
    style: { setProperty() {} },
    dataset: {} as Record<string, string>,
    classList: { add() {}, remove() {} },
    addEventListener() {},
    setAttribute() {},
    querySelector: () => makeEl(),
    contains: () => false,
    replaceChildren(...children: (string | { textContent: string })[]) {
      this.textContent = '';
      this.append(...children);
    },
    append(...children: (string | { textContent: string })[]) {
      for (const child of children) {
        if (child === null || child === undefined) continue;
        this.textContent += typeof child === 'string' ? child : child.textContent;
      }
    },
  });
  const document = {
    activeElement: null,
    getElementById: () => ({ textContent: JSON.stringify(data) }),
    createElement: () => makeEl(),
    createElementNS: () => makeEl(),
  };
  return runInNewContext(`${scripts}\n${expression}`, {
    document,
    history: { replaceState() {} },
    showAreas() {},
    URLSearchParams,
  });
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

test('the displayed landing changes without moving the row or the start', () => {
  const model = costModel(view([call(now, undefined, '1')], [landing(1, now)]));
  const item = {
    ...model.outcomes[0]!,
    confirmedAt: '2026-01-20T12:27:00Z',
    comparisonSeconds: 2 * 60 + 20,
    startToLandedSeconds: 29 * 60 + 20,
  };
  const cost = { ...model, outcomes: [item] };
  const column = "COLUMNS.find(column => column.key === 'landed')";
  assert.equal(evaluate(cost, `${column}.value(COST.outcomes[0])`), Date.parse(now));
  assert.equal(evaluate(cost, `${column}.cell(COST.outcomes[0])`), '2026-01-20 12:27');
  const ranked = "Array(3).fill({...COST.outcomes[0],state:'verified'})";
  assert.equal(evaluate(cost, `summaryOf(${ranked}).time.value`), 140);
  assert.equal(evaluate(cost, `summaryOf(${ranked}).verifiedTime.value`), 140);
  const timeline = page(cost, 'timelineOf(COST.outcomes[0])');
  assert.match(timeline, /Work started2026-01-20 11:57 UTC/u);
  assert.match(timeline, /Landed2026-01-20 12:27 UTC/u);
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

test('the page asks for a fetch until the decided pull request replaces the old number', async (t) => {
  const {
    world: { work, host, head: start, commitOn, world },
  } = await gitHostSetup(t, { origin: 'https://forge.example/team/app.git' });
  const base = commitOn(start, { old: 'old' }, 'Old work (#7)');
  const head = commitOn(base, { next: 'new' }, 'New work');
  const tree = git(work, ['rev-parse', head + '^{tree}']);
  const record = decisionText('tests', {
    repository: 'team/app',
    pullRequest: 7,
    base,
    head,
    tree,
  });
  const store = gitGovernanceStore({ repository: work, git: gitPath() }, 'gate-decision');
  await store.add(parseGovernanceRecord(record, 'gate-decision'));

  const observedAt = async (tip: string) => {
    git(work, ['update-ref', 'refs/remotes/origin/main', tip]);
    assert.equal(await run(['observe'], host), 0);
    const { deliveries } = JSON.parse(world.lines.at(-1)!);
    assert.equal(await run(['ui', '--no-open'], host), 0);
    const { page } = JSON.parse(world.lines.at(-1)!);
    const { unfetched, outcomes } = dataOf(readFileSync(page, 'utf8')).cost!;
    return { deliveries, unfetched, pulls: outcomes.map((row) => row.pullRequest) };
  };
  assert.deepEqual(await observedAt(base), { deliveries: 0, unfetched: 1, pulls: [] });
  assert.deepEqual(await observedAt(head), { deliveries: 1, unfetched: 0, pulls: [7] });
});

test('only the page lists the plan, once for all matching titles and only when needed', async (t) => {
  const {
    world: { work, host, head, commitOn, world },
  } = await gitHostSetup(t, { origin: 'https://forge.example/team/app.git' });
  const plain = commitOn(head, { 'docs/plan/PLAN.md': '## M1 Find books' }, 'Open the shop (#1)');
  const books = commitOn(
    plain,
    { 'docs/plan/M1.md': '# M1 Find books\n### M1.1 Choose a book\n- [x] delivered' },
    'M1.1 Define acceptance (#2)',
  );
  const planned = commitOn(books, { cart: 'empty' }, 'M1 Write plan (#3)');
  const absent = commitOn(head, { cart: 'new' }, 'M1.1 No plan (#4)');
  // A row needs what the gate decided, not only a landing.
  const store = gitGovernanceStore({ repository: work, git: gitPath() }, 'gate-decision');
  for (const [index, [base, landed]] of [
    [head, plain],
    [plain, books],
    [books, planned],
    [head, absent],
  ].entries()) {
    const tree = git(work, ['rev-parse', landed + '^{tree}']);
    const subject = { repository: 'team/app', pullRequest: index + 1, base, head: landed, tree };
    await store.add(parseGovernanceRecord(decisionText('tests', subject), 'gate-decision'));
  }
  const starts = channel('child_process');
  const check = async (tip: string, command: string[]) => {
    git(work, ['update-ref', 'refs/remotes/origin/main', tip]);
    const children: ChildProcess[] = [];
    const capture = (message: unknown) => {
      children.push((message as { process: ChildProcess }).process);
    };
    starts.subscribe(capture);
    try {
      assert.equal(await run(command, host), 0);
    } finally {
      starts.unsubscribe(capture);
    }
    const calls = children.map((child) => child.spawnargs);
    return calls.filter((args) => args.includes('ls-tree') && args.includes('docs/plan/')).length;
  };
  const page = async (tip: string, listings: number) => {
    assert.equal(await check(tip, ['ui', '--no-open']), listings);
    const html = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
    const { outcomes } = dataOf(html).cost!;
    if (tip === planned)
      assert.equal(
        outcomes.find((row) => row.pullRequest === 2)?.subject,
        'M1.1 Define acceptance',
      );
    return outcomes.map((row) => row.title).sort();
  };
  assert.equal(await check(planned, ['observe']), 0);
  assert.deepEqual(await page(plain, 0), ['Open the shop']);
  assert.deepEqual(await page(absent, 0), ['M1.1 No plan']);
  assert.deepEqual(await page(planned, 1), [
    'M1 Find books',
    'M1.1 Choose a book',
    'Open the shop',
  ]);
});

test('a confirmed direct push appears once with its commit and the cost of the session', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t, {
    origin: 'https://forge.example:8443/team/sub/app.git',
  });
  const { base, work, host } = world;
  // Give the direct delivery a measured criterion, with a result on the delivered tree.
  const head = commit(work, stock, measured(countedStock));
  const state = { defaultBranch: 'main', targetTip: base, branchName: branch, branchTip: head };
  const remote = makeFakeRemote(state);
  const session = sessionElsewhere(
    world.world,
    { '03:00': OUTPUT },
    SESSION_CANARY,
    realpathSync.native(work),
  );
  const now = Date.now();
  put(
    session,
    readFileSync(session, 'utf8')
      .replace('2030-01-02T02:59:40.000Z', new Date(now - 30_000).toISOString())
      .replace('2030-01-02T03:00:00.000Z', new Date(now - 10_000).toISOString()),
  );
  const result = await invoke({
    ...host,
    environment: { ...host.environment, CLAUDE_CODE_SESSION_ID: SESSION_CANARY },
    gitPush: () => remote.runner,
  });
  assert.equal(result.answer.outcome, 'merged', JSON.stringify(result.answer));
  assert.equal(state.targetTip, head);
  const store = gitGovernanceStore({ repository: work, git: gitPath() }, 'gate-decision');
  const decisions = await store.list();
  assert.equal(decisions.length, 1);
  assert.deepEqual(decisions[0]!.record, {
    schemaVersion: 2,
    kind: 'gate-decision',
    decision: 'merge',
    effectLevel: 'required',
    subject: {
      host: 'forge.example',
      port: '8443',
      path: 'team/sub/app',
      target: 'main',
      base,
      head,
      tree: git(work, ['rev-parse', head + '^{tree}']),
    },
    inputs: { verify: result.answer.green },
  });
  git(work, ['update-ref', 'refs/remotes/origin/main', state.targetTip]);
  assert.equal(await run(['observe'], host), 0);
  const observed = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(observed.deliveries, 1);
  assert.equal(await run(['ui', '--no-open'], host), 0);
  const html = readFileSync(JSON.parse(world.world.lines.at(-1)!).page, 'utf8');
  const page = dataOf(html);
  const deliveries = page.cost!.outcomes.filter((row) => row.state === 'verified');
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.id, head);
  assert.equal(deliveries[0]!.pullRequest, null);
  // The first of the two commits that the push brought names the delivery.
  assert.equal(deliveries[0]!.title, 'Invented delivery');
  assert.deepEqual(
    deliveries[0]!.evidence.gate.map(({ decision, reasons }) => [decision, reasons]),
    [['merge', []]],
  );
  assert.deepEqual(observed.proofs, { verified: 1, open: 0, earlier: 0 });
  assert.equal(Number(deliveries[0]!.cost.max) / 1e9, priceOf(1));
  assert.ok(html.includes(head.slice(0, 8)));
  // The same commits in a different project are no evidence for that project.
  git(work, ['remote', 'set-url', 'origin', 'https://forge.example:8444/team/sub/app.git']);
  assert.equal(await run(['observe'], host), 0);
  assert.equal(JSON.parse(world.world.lines.at(-1)!).deliveries, 0);
});

test('one history can hold a pull and two direct deliveries, even with an issue number and identical trees', async (t) => {
  const {
    world: { work, host, head, base, world },
  } = await gitHostSetup(t, {
    origin: 'ssh://git@forge.example:2222/team/app.git',
  });
  const store = gitGovernanceStore({ repository: work, git: gitPath() }, 'gate-decision');
  const tree = git(work, ['rev-parse', head + '^{tree}']);
  const old = decisionText('tests', { repository: 'team/app', pullRequest: 7, base, head, tree });
  await store.add(parseGovernanceRecord(old, 'gate-decision'));
  let parent = head;
  const expected = ['7'];
  for (const subject of ['Direct (#7)', 'Another']) {
    git(work, ['commit', '--allow-empty', '-qm', subject]);
    const commit = git(work, ['rev-parse', 'HEAD']);
    await store.add({
      schemaVersion: 2,
      kind: 'gate-decision',
      decision: 'merge',
      effectLevel: 'required',
      subject: {
        host: 'forge.example',
        port: '2222',
        path: 'team/app',
        target: 'main',
        base: parent,
        head: commit,
        tree,
      },
      inputs: { verify: 'a'.repeat(64) },
    });
    expected.push(commit);
    parent = commit;
  }
  git(work, ['update-ref', 'refs/remotes/origin/main', parent]);
  assert.equal(await run(['observe'], host), 0);
  assert.equal(JSON.parse(world.lines.at(-1)!).deliveries, 3);
  assert.equal(await run(['ui', '--no-open'], host), 0);
  const page = dataOf(readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8'));
  assert.deepEqual(page.cost!.outcomes.map(({ id }) => id).sort(), expected.sort());
});

test('a newly selected default branch after the push leaves no local landing', async (t) => {
  const {
    world: { host, work, base, head },
    branch,
    invoke,
  } = await gitHostSetup(t);
  const state = {
    defaultBranch: 'main',
    targetTip: base,
    branchName: branch,
    branchTip: head,
    confirmOutcome() {
      return {
        exit: 0,
        stdout: 'ref: refs/heads/stable\tHEAD\n' + head + '\tHEAD\n' + head + '\trefs/heads/main\n',
        stderr: '',
      };
    },
  };
  const remote = makeFakeRemote(state);
  const result = await invoke({ ...host, gitPush: () => remote.runner });
  assert.equal(state.targetTip, head);
  assert.equal(result.answer.refusal, 'update_unconfirmed');
  assert.equal(git(work, ['for-each-ref', 'refs/temrax/decisions']), '');
});

test('a confirmed advance with an unavailable local store warns without asking for another push', async (t) => {
  const {
    world: { host, work, base, head },
    branch,
    invoke,
  } = await gitHostSetup(t);
  git(work, ['update-ref', 'refs/temrax/decisions/occupied', base]);
  const state = { defaultBranch: 'main', targetTip: base, branchName: branch, branchTip: head };
  const remote = makeFakeRemote(state);
  const result = await invoke({ ...host, gitPush: () => remote.runner });
  assert.equal(state.targetTip, head);
  assert.equal(result.answer.outcome, 'merged');
  assert.match(result.answer.message, /could not record.*Do not push again/u);
  assert.equal(remote.pushInvocations.length, 1);
});

test('a refused or unconfirmed direct push never records a landing, even if the tip later matches', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t);
  const { base, head, work, host } = world;
  const state = { defaultBranch: 'main', targetTip: base, branchName: branch, branchTip: head };
  for (const refusal of ['branch_protected', 'stale_base', 'update_unconfirmed']) {
    const remote = makeFakeRemote({
      ...state,
      ...(refusal === 'update_unconfirmed'
        ? { confirmOutcome: () => ({ exit: 0, stdout: base + '\trefs/heads/main\n', stderr: '' }) }
        : {
            pushOutcome: () =>
              refusal === 'branch_protected'
                ? {
                    exit: 1,
                    stdout: '',
                    stderr:
                      'remote: GitLab: You are not allowed to push code to protected branches on this project.\n',
                  }
                : {
                    exit: 1,
                    stdout: '!\t' + head + ':refs/heads/main\t[rejected] (stale info)\n',
                    stderr: '',
                  },
          }),
    });
    const result = await invoke({ ...host, gitPush: () => remote.runner });
    assert.equal(result.answer.refusal, refusal);
    assert.equal(git(work, ['for-each-ref', 'refs/temrax/decisions']), '');
  }
  git(work, ['update-ref', 'refs/remotes/origin/main', head]);
  assert.equal(await run(['observe'], host), 0);
  assert.equal(JSON.parse(world.world.lines.at(-1)!).deliveries, 0);
});

test('a row shows the title of its delivery as text, and the search finds it', () => {
  const hostile = 'M1.1 <img src=x> </script>';
  const delivered = view([call(now, undefined, '1')], [landing(1, now)]);
  const titles = Object.assign(new Map([['1'.repeat(40), hostile]]), {
    subjects: new Map([['1'.repeat(40), 'M1.1 Enable enrolment']]),
  });
  const model = costModel(delivered, undefined, undefined, titles);
  assert.equal(model.outcomes[0]!.title, hostile);
  const column = "COLUMNS.find(column => column.key === 'outcome')";
  assert.ok(page(model, `${column}.cell(COST.outcomes[0], '#1 ')`).includes(hostile));
  const found = (search: string) =>
    evaluate<number>(
      model,
      `select(COST, {period:'all',result:'',implementer:'',reviewer:'',search:'${search}'}, 0).outcomes.length`,
    );
  assert.deepEqual([found('m1.1 <IMG'), found('ENROLMENT'), found('basket')], [1, 1, 0]);
  const html = renderPage({
    format: 'temrax-ui/1',
    generatedAt: now,
    project: { name: 'toy/example', github: 'toy/example' },
    journal: { state: 'collected', code: null, message: null, lastCollection: null },
    cost: model,
  });
  assert.ok(!html.includes('<img src=x>'));
  assert.equal(dataOf(html).cost!.outcomes[0]!.title, hostile);
  // Without a title the row is as it was.
  assert.equal(costModel(delivered).outcomes[0]!.title, undefined);
});

test('timed-out observer sources appear in costModel and mount a notice in drawArea on the UI page', () => {
  const pageScript = (name: string) =>
    readFileSync(new URL(`../src/ui/page/${name}`, import.meta.url), 'utf8');
  interface FakeNode {
    readonly tag: string;
    readonly children: (FakeNode | string)[];
    readonly style: { setProperty(name: string, value: string): void };
    readonly classList: { add(...names: string[]): void; remove(...names: string[]): void };
    readonly dataset: Record<string, string>;
    append(...items: (FakeNode | string)[]): void;
    replaceChildren(...items: (FakeNode | string)[]): void;
    contains(other: unknown): boolean;
    querySelector(selector: string): FakeNode | null;
    setAttribute(name: string, value: string): void;
    addEventListener(name: string, handler: unknown): void;
    textContent: string;
  }
  const makeNode = (tag: string): FakeNode => {
    const children: (FakeNode | string)[] = [];
    return {
      tag,
      children,
      style: { setProperty() {} },
      classList: { add() {}, remove() {} },
      dataset: {},
      append(...items) {
        children.push(...items);
      },
      replaceChildren(...items) {
        children.length = 0;
        children.push(...items);
      },
      contains: () => false,
      querySelector: () => null,
      setAttribute() {},
      addEventListener() {},
      get textContent() {
        return children
          .map((child) => (typeof child === 'string' ? child : child.textContent))
          .join('');
      },
      set textContent(value: string) {
        children.length = 0;
        children.push(value);
      },
    };
  };
  const mountCostArea = (cost: CostModel): string => {
    const html = renderPage({
      format: 'temrax-ui/1',
      generatedAt: now,
      project: { name: 'org/repo', github: 'org/repo' },
      journal: { state: 'collected', code: null, message: null, lastCollection: null },
      cost,
    });
    const json = dataOf(html);
    const fakeDocument = {
      activeElement: null,
      getElementById: (id: string) =>
        id === 'data' ? { textContent: JSON.stringify(json) } : makeNode('div'),
      createElement: (tag: string) => makeNode(tag),
      createElementNS: (_ns: string, tag: string) => makeNode(tag),
    };
    const nodes: (FakeNode | null)[] = runInNewContext(
      `${pageScript('parts.js')}\n${pageScript('figures.js')}\n${pageScript('outcomes.js')}\n${pageScript('detail.js')}\n${pageScript('cost.js')}\n[drawArea(AREAS[0], [], new URLSearchParams())].flat(Infinity)`,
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
  };

  const normal = costModel(
    view(
      [call('2026-01-19T10:00:00Z', 'claude-haiku-5-5', '1')],
      [landing(1, '2026-01-19T12:00:00Z')],
    ),
  );
  assert.equal(normal.timedOut, undefined);
  assert.doesNotMatch(mountCostArea(normal), /Incomplete reading \(time limit reached\)/u);

  const timedOutView: JournalView = {
    ...view(
      [call('2026-01-19T10:00:00Z', 'claude-haiku-5-5', '1')],
      [landing(1, '2026-01-19T12:00:00Z')],
    ),
    timedOut: ['gate-local', 'process-change'],
  };
  const cost = costModel(timedOutView);
  assert.deepEqual(cost.timedOut, ['gate-local', 'process-change']);

  const mounted = mountCostArea(cost);
  assert.match(mounted, /Incomplete reading \(time limit reached\)/u);
  assert.match(mounted, /gate decisions and process history/u);
});

test('V1.298: direct commits to main without Temrax or a pull request since the first recorded delivery are noted once without new rows', async (t) => {
  const {
    world: { work, host, base, world },
  } = await gitHostSetup(t, {
    origin: 'ssh://git@forge.example:2222/team/app.git',
  });
  const store = gitGovernanceStore({ repository: work, git: gitPath() }, 'gate-decision');
  const pageScript = (name: string) =>
    readFileSync(new URL(`../src/ui/page/${name}`, import.meta.url), 'utf8');
  interface FakeNode {
    readonly children: (FakeNode | string)[];
    readonly style: { setProperty(name: string, value: string): void };
    readonly classList: { add(...names: string[]): void; remove(...names: string[]): void };
    readonly dataset: Record<string, string>;
    append(...items: (FakeNode | string)[]): void;
    replaceChildren(...items: (FakeNode | string)[]): void;
    contains(other: unknown): boolean;
    querySelector(selector: string): FakeNode | null;
    setAttribute(name: string, value: string): void;
    addEventListener(name: string, handler: unknown): void;
    textContent: string;
  }
  const makeNode = (): FakeNode => {
    const children: (FakeNode | string)[] = [];
    const classes = new Set<string>();
    const node: FakeNode = {
      children,
      style: { setProperty() {} },
      classList: {
        add(...names) {
          for (const name of names) classes.add(name);
        },
        remove(...names) {
          for (const name of names) classes.delete(name);
        },
      },
      dataset: {},
      append(...items) {
        children.push(...items);
      },
      replaceChildren(...items) {
        children.length = 0;
        children.push(...items);
      },
      contains: () => false,
      querySelector(selector) {
        if (selector.startsWith('.') && classes.has(selector.slice(1))) return node;
        for (const child of children) {
          if (typeof child === 'string') continue;
          const found = child.querySelector(selector);
          if (found) return found;
        }
        return null;
      },
      setAttribute(name, value) {
        if (name === 'class') for (const part of value.split(/\s+/u)) if (part) classes.add(part);
      },
      addEventListener() {},
      get textContent() {
        return children
          .map((child) => (typeof child === 'string' ? child : child.textContent))
          .join('');
      },
      set textContent(value: string) {
        children.length = 0;
        children.push(value);
      },
    };
    return node;
  };
  const renderCostText = (html: string): string => {
    const json = dataOf(html);
    const fakeDocument = {
      activeElement: null,
      getElementById: (id: string) =>
        id === 'data' ? { textContent: JSON.stringify(json) } : makeNode(),
      createElement: () => makeNode(),
      createElementNS: () => makeNode(),
    };
    const nodes: (FakeNode | null)[] = runInNewContext(
      `${pageScript('parts.js')}\n${pageScript('figures.js')}\n${pageScript('outcomes.js')}\n${pageScript('detail.js')}\n${pageScript('cost.js')}\n[drawArea(AREAS[0], [], new URLSearchParams())].flat(Infinity)`,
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
  };

  // Start on a clean main branch containing an unrecorded PR and a direct commit after it, both
  // before the first recorded delivery (neither may trigger or inflate the post-delivery count).
  git(work, ['checkout', '--quiet', '-B', 'main', base]);
  git(work, ['commit', '--allow-empty', '-qm', 'Unrecorded PR before first delivery (#1)']);
  git(work, ['commit', '--allow-empty', '-qm', 'Direct commit before first recorded delivery']);
  const beforeFirst = git(work, ['rev-parse', 'HEAD']);
  const recordDelivery = async (from: string, to: string) => {
    await store.add({
      schemaVersion: 2,
      kind: 'gate-decision',
      decision: 'merge',
      effectLevel: 'required',
      subject: {
        host: 'forge.example',
        port: '2222',
        path: 'team/app',
        target: 'main',
        base: from,
        head: to,
        tree: git(work, ['rev-parse', `${to}^{tree}`]),
      },
      inputs: { verify: 'a'.repeat(64) },
    });
  };

  // 1. First recorded delivery with 0 direct commits after it: sentence is omitted in observe and on the page.
  git(work, ['commit', '--allow-empty', '-qm', 'First Temrax delivery']);
  const d1 = git(work, ['rev-parse', 'HEAD']);
  await recordDelivery(beforeFirst, d1);
  git(work, ['update-ref', 'refs/remotes/origin/main', d1]);
  world.output.stderr = '';
  assert.equal(await run(['observe'], host), 0);
  const obs0 = JSON.parse(world.lines.at(-1)!);
  assert.equal(obs0.directCommits, undefined);
  assert.equal(obs0.directCommitsNote, undefined);
  assert.doesNotMatch(world.output.stderr, /no matching delivery record in this clone/u);
  assert.equal(await run(['ui', '--no-open'], host), 0);
  const html0 = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
  assert.equal(dataOf(html0).cost!.directCommits, undefined);
  assert.doesNotMatch(renderCostText(html0), /no matching delivery record in this clone/u);

  // 2. One direct commit pushed straight to main (no Temrax, no PR): singular sentence, no new row.
  git(work, ['commit', '--allow-empty', '-qm', 'Emergency hotfix on main']);
  const hotfix = git(work, ['rev-parse', 'HEAD']);
  git(work, ['update-ref', 'refs/remotes/origin/main', hotfix]);
  const oneSentence =
    'At least 1 commit on the main branch has no matching delivery record in this clone since the first recorded delivery; it is not in the table.';
  world.output.stderr = '';
  assert.equal(await run(['observe'], host), 0);
  const obs1 = JSON.parse(world.lines.at(-1)!);
  assert.equal(obs1.directCommits, 1);
  assert.equal(obs1.directCommitsNote, oneSentence);
  assert.ok(world.output.stderr.includes(oneSentence), world.output.stderr);
  assert.equal(await run(['ui', '--no-open'], host), 0);
  const html1 = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
  const data1 = dataOf(html1);
  assert.equal(data1.cost!.directCommits, 1);
  assert.deepEqual(
    data1.cost!.outcomes.filter(({ id }) => id !== '1').map(({ id }) => id),
    [d1],
  );
  assert.ok(!data1.cost!.outcomes.some(({ id }) => id === hotfix));
  assert.ok(renderCostText(html1).includes(oneSentence));

  // 3. A manual PR merge adds its own table row and does NOT increment directCommits.
  git(work, ['commit', '--allow-empty', '-qm', 'Manual PR merge (#20)']);
  const manualPr = git(work, ['rev-parse', 'HEAD']);
  git(work, ['update-ref', 'refs/remotes/origin/main', manualPr]);
  assert.equal(await run(['observe'], host), 0);
  assert.equal(JSON.parse(world.lines.at(-1)!).directCommits, 1);

  // 4. A second direct commit followed by a fast-forward Temrax delivery (branch merged main first):
  //    count becomes 2 (branch's own commit is not counted as a direct push), plural sentence, no direct rows.
  git(work, ['commit', '--allow-empty', '-qm', 'Colleague direct push']);
  const colleague = git(work, ['rev-parse', 'HEAD']);
  git(work, ['checkout', '--quiet', '-b', 'feature/after-colleague', manualPr]);
  git(work, ['commit', '--allow-empty', '-qm', 'Feature work before merge']);
  git(work, ['merge', '--quiet', '--no-edit', colleague]);
  const d2 = git(work, ['rev-parse', 'HEAD']);
  await recordDelivery(colleague, d2);
  git(work, ['checkout', '--quiet', 'main']);
  git(work, ['merge', '--quiet', '--ff-only', d2]);
  git(work, ['update-ref', 'refs/remotes/origin/main', d2]);

  const twoSentence =
    'At least 2 commits on the main branch have no matching delivery record in this clone since the first recorded delivery; they are not in the table.';
  world.output.stderr = '';
  assert.equal(await run(['observe'], host), 0);
  const obs2 = JSON.parse(world.lines.at(-1)!);
  assert.equal(obs2.directCommits, 2);
  assert.equal(obs2.directCommitsNote, twoSentence);
  assert.ok(world.output.stderr.includes(twoSentence), world.output.stderr);
  assert.equal(await run(['ui', '--no-open'], host), 0);
  const html2 = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
  const data2 = dataOf(html2);
  assert.equal(data2.cost!.directCommits, 2);
  assert.deepEqual(
    data2
      .cost!.outcomes.filter(({ id }) => id !== '1')
      .map(({ id }) => id)
      .sort(),
    [d1, '20', d2].sort(),
  );
  assert.ok(!data2.cost!.outcomes.some(({ id }) => id === hotfix || id === colleague));
  assert.ok(renderCostText(html2).includes(twoSentence));
});

test('V1.298: directCommitsSinceFirstDelivery uses O(1) index lookups independent of preceding history length', () => {
  for (const preceding of [0, 10_000, 100_000]) {
    let gets = 0;
    const recordedCommit = '1'.repeat(40);
    const backing = new Map<string, number>([[recordedCommit, preceding]]);
    const unnamedThrough = {
      ...backing,
      get(key: string) {
        gets += 1;
        return backing.get(key);
      },
      has: (key: string) => backing.has(key),
      entries: () => backing.entries(),
      keys: () => backing.keys(),
      values: () => backing.values(),
      forEach: backing.forEach.bind(backing),
      [Symbol.iterator]: () => backing[Symbol.iterator](),
      get size() {
        return backing.size;
      },
    } satisfies ReadonlyMap<string, number>;
    const count = directCommitsSinceFirstDelivery(
      { totalUnnamed: preceding + 1, unnamedThrough },
      [{ delivery: '10', merges: [{ commit: recordedCommit }] }],
      { deliveries: [] },
      new Set(['10']),
    );
    assert.equal(count, 1, `preceding=${preceding}`);
    assert.equal(gets, 1, `lookup count must stay constant for preceding=${preceding}`);
  }
  // Verify analyze() populates evidencedDeliveries in its single pass without rescanning.
  const evidenced = new Set<string>();
  const verificationEvent: ObserverEvent = {
    schemaVersion: 1,
    kind: 'verification_outcome',
    eventId: 'f'.repeat(64),
    occurredAt: now,
    observedAt: now,
    stream: 'operational',
    source: { adapter: 'verify-result', adapterVersion: 1, formatVersion: '1' },
    context: { delivery: '4' },
    payload: {
      run: 'e'.repeat(64),
      status: 'passed',
      complete: true,
      gateValid: true,
      candidate: 'c'.repeat(40),
    },
  };
  const { lines, refused } = journalLines(null, [verificationEvent], now, false);
  assert.equal(refused, 0);
  analyze(
    {
      journalLines: lines,
      attribution: { attributed: [] },
      deliveries: [landing(4, now)],
      predicate: mergedWithRouterApprovalPredicate,
      catalog: bundledCatalog,
      expectedSources: [],
    },
    undefined,
    undefined,
    evidenced,
  );
  assert.deepEqual([...evidenced], ['4']);
});

test('V1.306: first-day UI empty state, single-outcome filter hiding, partial-cost note, and polished copy', () => {
  const css = readFileSync(new URL('../src/ui/page/page.css', import.meta.url), 'utf8');
  // 1. Performance empty state explains time-to-land/reviews instead of repeating Cost copy.
  const emptyCost = costModel(view([]));
  const perfEmpty = evaluate<string>(
    emptyCost,
    '[drawArea(AREAS[1], [], new URLSearchParams())].flat(Infinity).map(n => n?.textContent).join(" ")',
  );
  assert.match(perfEmpty, /took to land, along with its reviews and findings/u);
  assert.doesNotMatch(
    perfEmpty,
    /what a verified change.*cost you|whose required tests and checks passed/u,
  );

  // 2. Single-outcome Cost view hides the filter panel when no filter is active,
  //    keeps "not an invoice", and avoids contradicting "Not recorded, and why:".
  const oneOutcome = costModel(view([call(now, 'claude-haiku-5-5', '1')], [landing(1, now)]));
  const oneText = evaluate<string>(
    oneOutcome,
    '[drawArea(AREAS[0], [], new URLSearchParams())].flat(Infinity).map(n => n?.textContent).join(" ")',
  );
  assert.doesNotMatch(oneText, /Clear filters/u);
  assert.match(oneText, /not an invoice/u);
  assert.doesNotMatch(oneText, /and no invoice/u);
  const oneDetail = evaluate<string>(
    oneOutcome,
    'costInside({ ...COST.outcomes[0], complete: true, missing: {}, demanded: [], work: [{ ...COST.outcomes[0].work[0], role: "implementer", paidBy: [] }] }).map(n => n?.textContent).join(" ")',
  );
  assert.match(oneDetail, /No cost record of this change is known to be missing\./u);
  assert.match(oneDetail, /Regardless of billing plan, cost is shown as the API equivalent\./u);

  // 3. Multiple outcomes show the filter panel with unified "effort not recorded" wording and
  //    Performance comparison heading "Compare setups or periods".
  const sixOutcomes = costModel(
    view(
      [1, 2, 3, 4, 5, 6].map((n) =>
        call(now, n % 2 === 0 ? 'gpt-6.1-sol' : 'claude-haiku-5-5', String(n)),
      ),
      [1, 2, 3, 4, 5, 6].map((n) => landing(n, now)),
    ),
  );
  const sixText = evaluate<string>(
    sixOutcomes,
    '[drawArea(AREAS[0], [], new URLSearchParams())].flat(Infinity).map(n => n?.textContent).join(" ")',
  );
  assert.match(sixText, /Clear filters/u);
  assert.match(sixText, /effort not recorded/u);
  assert.doesNotMatch(sixText, /effort unknown/u);
  const perfSix = evaluate<string>(
    sixOutcomes,
    'comparePanel(COST, { by: "setup", a: "", b: "" }, () => {}).textContent',
  );
  assert.match(perfSix, /Compare setups or periods/u);
  assert.doesNotMatch(perfSix, /What a change brought/u);

  // 4. All-in KPI explains when verified > priced pulls All-in below Direct.
  const partialNotes = evaluate<string>(
    sixOutcomes,
    'keyFigures({ ...figuresOf(COST), verified: 10, priced: 8, unsure: 2, unknown: 2, partial: 0 }, COST).textContent',
  );
  assert.match(partialNotes, /including 2 with no recorded cost, so this can sit below Direct/u);

  // 5. Mobile horizontal-scroll hint exists in page.css.
  assert.match(css, /Swipe horizontally for more columns/u);
});

/** Amounts below are cents. No catalog or clock is involved in the comparison. */
function comparisonChange(
  model: string,
  cents: number,
  minutes: number | null,
): CostModel['outcomes'][number] {
  const item = costModel(view([call(now, undefined, '1')], [landing(1, now)])).outcomes[0]!;
  const amount = String(cents * 10_000_000);
  return {
    ...item,
    state: 'verified',
    level: 'tests',
    implementer: { model, effort: null },
    startToLandedSeconds: minutes === null ? null : minutes * 60,
    cost: { ...item.cost, valued: 1, min: amount, max: amount, gaps: {} },
  };
}

function comparison(...outcomes: CostModel['outcomes'][number][]): CostModel {
  return {
    ...costModel(view([])),
    outcomes: outcomes.map((item, index) => ({ ...item, id: String(index + 1) })),
  };
}

test('an unpriced call prevents a cost rank and a difference without changing the result', () => {
  const a = comparisonChange('a', 10, 60);
  const b = comparisonChange('b', 5, 20);
  const partial = { ...b, cost: { ...b.cost, gaps: { model_not_in_catalog: 1 } } };
  const priced = { ...b, cost: { ...b.cost, valued: 2, min: '150000000', max: '150000000' } };
  const rows = (item: typeof a) =>
    evaluate<string>(
      comparison(a, a, a, item, item, item),
      'setupsOf(COST.outcomes).map(r=>[r.implementer.model,r.verified,money(r.allIn),String(r.size)].join("/")).join(" ")',
    );
  assert.equal(rows(partial), 'a/3/0.10/100000000 b/3/0.05/null');
  assert.equal(rows(priced), 'a/3/0.10/100000000 b/3/0.15/150000000');
  const panel = (item: typeof a) =>
    page(
      comparison(a, a, a, item, item, item),
      'comparePanel(COST, { by: "setup", a: "a|", b: "b|" }, () => {})',
    );
  assert.match(panel(partial), /unpriced usage/iu);
  assert.doesNotMatch(panel(partial), /−0\.05/u);
  assert.match(panel(priced), /\+0\.05/u);
});

test('speed ranks use verified changes and show the number timed beside the median', () => {
  const a = comparisonChange('a', 10, 60);
  const fast = { ...a, state: 'not_verified' as const, startToLandedSeconds: 300 };
  const b = comparisonChange('b', 15, 20);
  const model = comparison(a, a, a, fast, fast, fast, fast, b, b, b, {
    ...b,
    startToLandedSeconds: null,
  });
  const speed = page(model, 'speedPanel(COST.outcomes)');
  assert.match(speed, /20 min.*3 of 4.*1 h 0 min.*3 of 3/u);
  assert.doesNotMatch(speed, /5 min/u);
  assert.match(page(model, 'setupPanel(COST,figuresOf(COST))'), /1 h 0 min.*3 of 3/u);
  assert.match(page(model, 'comparePanel(COST, {by:"setup",a:"a|",b:"b|"},()=>{})'), /−40 min/u);
});

test('rank and compare within a recorded review level, keeping unknown spending in the total', () => {
  const a = comparisonChange('a', 10, 60);
  const b = { ...comparisonChange('b', 15, 20), level: 'tests + review' as const };
  const unknown = { ...a, level: null };
  const model = comparison(a, a, b, b, b, { ...a, level: b.level }, unknown, unknown, unknown);
  const rows = evaluate<string>(
    model,
    'JSON.stringify(setupsOf(COST.outcomes).map(r=>[r.implementer.model,r.verified,String(r.size)]))',
  );
  assert.deepEqual(JSON.parse(rows), [
    ['a', 2, 'null'],
    ['b', 3, '150000000'],
    ['a', 1, 'null'],
    ['a', 3, 'null'],
  ]);
  assert.equal(evaluate(model, 'money(figuresOf(COST).recorded)'), '1.05');
  const distinct = comparison(a, a, a, b, b, b);
  const panel = page(distinct, 'comparePanel(COST,{by:"setup",a:"a|",b:"b|"},()=>{})');
  assert.match(panel, /No changes with the same kind of check on both sides\./u);
  assert.doesNotMatch(panel, /−40 min|\+0\.05/u);
});

test('periods and marks compare verified times only across matching review levels', () => {
  const earlier = { ...comparisonChange('a', 10, 60), landedAt: '2026-01-10T12:00:00Z' };
  const later = { ...comparisonChange('b', 15, 20), landedAt: '2026-01-16T12:00:00Z' };
  const changes = [{ at: '2026-01-13T12:00:00Z', mark: 'trial', groups: [] }];
  const render = (by: string, level: typeof later.level) => {
    const item = { ...later, level };
    const model = comparison(earlier, earlier, earlier, item, item, item);
    return page({ ...model, changes }, `comparePanel(COST, {...FILTERS,by:"${by}",a:""},()=>{})`);
  };
  for (const by of ['period', 'change']) {
    assert.match(render(by, 'tests'), /Verified · checked by tests.*−40 min.*\+0\.05/u);
    assert.doesNotMatch(render(by, 'tests + review'), /−40 min|\+0\.05/u);
    assert.doesNotMatch(render(by, null), /−40 min|\+0\.05/u);
  }
});

type Criteria = DeliveryProof['criteria'];
const result: Criteria[number] = {
  id: 'units-after',
  text: 'Stock <b>"two"</b>',
  expected: '2',
  named: 'before',
  in: null,
  reason: null,
  state: 'proven',
  by: 'test',
  changed: null,
};
const fileLine: Criteria[number] = {
  ...result,
  id: 'install-doc',
  by: 'file',
  in: 'docs/setup.md',
};
const testRecord = (criteria: Criteria, review: DeliveryProof['review'] = null): DeliveryProof => ({
  kind: 'delivery-proof',
  schemaVersion: 1,
  subject: { base: 'a'.repeat(40), head: 'b'.repeat(40), tree: 'a'.repeat(40) },
  verify: 'a'.repeat(64),
  unreadable: 0,
  criteria,
  none: null,
  review,
});
function evidenceModel(
  record: DeliveryProof | null,
  since: string | null = now,
  reason?: OpenLanding,
) {
  const input = view([call(now, undefined, '1')], [landing(1, now)]);
  const items = input.analysis.deliveries.map((item) => ({
    ...item,
    judgement: { ...item.judgement, checked: true, reasons: [] },
  }));
  const proof: LandingProof<DeliveryProof> | null = reason
    ? { state: 'open', reason, record }
    : record
      ? { state: 'verified', record }
      : null;
  return costModel({
    ...input,
    analysis: { ...input.analysis, deliveries: items },
    proofsSince: since,
    landingProofs: new Map(proof ? [['1'.repeat(40), proof]] : []),
  });
}

test('the cost page preserves passed checks before proof collection and never mixes their figures', () => {
  const past = evidenceModel(null, null);
  const previous = evidenceModel(null, '2026-02-05T00:00:00Z');
  const absent = evidenceModel(null);
  const present = evidenceModel(testRecord([result]));
  assert.equal(past.outcomes[0]!.state, 'earlier');
  assert.equal(previous.outcomes[0]!.state, 'earlier');
  assert.equal(absent.outcomes[0]!.state, 'proof_open');
  assert.equal(present.outcomes[0]!.state, 'verified');
  assert.match(page(past), /Checks passed/u);
  assert.doesNotMatch(page(past), /before 1\.6\.0|No verified outcome yet/iu);
  assert.match(page(previous), /All-in cost per change with passed checks/u);
  assert.match(page(previous), /Checks passed \(before 1\.6\.0\)/u);
  assert.match(
    page(absent, 'checksOf(COST.outcomes[0])'),
    /No proof is stored on this computer for this landing\./u,
  );
  const older = { ...previous.outcomes[0]!, level: 'tests' as const };
  const latest = present.outcomes[0]!;
  const model = { ...present, outcomes: [...Array.from({ length: 12 }, () => older), latest] };
  assert.equal(
    evaluate(model, 'money(figuresOf(COST).allIn)'),
    evaluate(present, 'money(figuresOf(COST).allIn)'),
  );
  assert.match(page(model), /12 changes landed before 1\.6\.0/u);
  assert.match(page(model), /Before 1\.6\.0 · checks passed by tests/u);
  assert.equal(
    evaluate(model, 'matchedReviews(COST.outcomes.slice(0,12),COST.outcomes.slice(12)).length'),
    0,
  );
});

test('the subtitle and the command share the criterion counts, checker and notes', () => {
  const another = { ...result, id: 'balance-after' };
  const mixed = [
    result,
    { ...another, id: 'vet', by: 'check' as const },
    { ...fileLine, in: 'README.md' },
  ];
  const cases: readonly [DeliveryProof, string][] = [
    [
      testRecord(
        [
          { ...fileLine, in: 'a.md' },
          { ...fileLine, id: 'second-line', in: 'b.md' },
        ],
        { request: true },
      ),
      'Verified · 2 of 2 criteria · Reviewed by a second model · 1 checked by a line in a.md, 1 by a line in b.md',
    ],
    [
      testRecord([fileLine, { ...fileLine, id: 'second-line' }], { request: true }),
      'Verified · 2 of 2 criteria · Checked by lines in docs/setup.md and a second model',
    ],
    [
      testRecord(mixed, { request: true }),
      'Verified · 3 of 3 criteria · Reviewed by a second model · 1 checked by a test, 1 by vet, 1 by a line in README.md',
    ],
    [
      testRecord(mixed),
      'Verified · 3 of 3 criteria · 1 checked by a test, 1 by vet, 1 by a line in README.md',
    ],
    [testRecord([result, another]), 'Verified · 2 of 2 criteria · Checked by tests'],
    [
      testRecord([result, another], { request: true }),
      'Verified · 2 of 2 criteria · Checked by tests and a second model',
    ],
    [
      testRecord([result, fileLine]),
      'Verified · 2 of 2 criteria · 1 checked by a test, 1 by a line in docs/setup.md',
    ],
    [testRecord([fileLine]), 'Verified · 1 of 1 criterion · Checked by a line in docs/setup.md'],
    [
      testRecord([result, { ...another, id: 'audit', by: 'check' }]),
      'Verified · 2 of 2 criteria · 1 checked by a test, 1 by audit',
    ],
    [
      testRecord([
        result,
        another,
        {
          ...another,
          id: 'balnce-after',
          state: 'dropped',
          by: null,
          reason: 'typing error, now balance-after',
        },
      ]),
      'Verified · 2 of 2 criteria · Checked by tests; 1 dropped: balnce-after (typing error, now balance-after)',
    ],
    [
      testRecord([{ ...result, changed: { in: null, expected: '3' }, named: 'after' }, another]),
      'Verified · 2 of 2 criteria · Checked by tests; 1 expected value changed: units-after (first 3, now 2)',
    ],
    [
      testRecord([
        result,
        {
          ...another,
          state: 'dropped',
          by: null,
          reason: 'superseded',
          changed: { in: null, expected: '3' },
        },
      ]),
      'Verified · 1 of 1 criterion · Checked by a test; 1 dropped: balance-after (superseded); 1 expected value changed: balance-after (first 3, now 2)',
    ],
  ];
  for (const [proof, words] of cases) {
    const model = evidenceModel(proof);
    assert.ok(page(model).includes(words), words);
    const detail = page(model, 'checksOf(COST.outcomes[0])');
    assert.ok(detail.includes('Stock <b>"two"</b>'));
    assert.ok(detail.includes('Criteria'));
    if (proof.criteria.some((c) => c.named === 'after'))
      assert.match(detail, /named after the work began.*first 3/u);
    if (proof.review)
      assert.match(detail, /A second model compared the criteria with your request/u);
  }
  const line = evidenceModel(testRecord([fileLine]));
  assert.match(page(line), /Verified · no test involved/u);
  assert.doesNotMatch(page(line, 'checksOf(COST.outcomes[0])'), /project's tests ran/u);
});

test('a known open reason stays beside the checked landing, even without criteria', () => {
  const item = { ...result, id: 'stock', state: 'open' as const, by: null, reason: 'not_reported' };
  const partial = evidenceModel(testRecord([result, item]), now, 'criteria_open');
  assert.match(page(partial), /Checks passed, proof open · 1 of 2 criteria proven/u);
  assert.match(
    page(partial, 'checksOf(COST.outcomes[0])'),
    /No test reported a value for stock\./u,
  );
  const none = evidenceModel(
    { ...testRecord([]), none: 'only a dependency update' },
    now,
    'no_criteria',
  );
  assert.match(page(none), /Checks passed, proof open · No result named/u);
  const detail = (model: typeof none) => page(model, 'checksOf(COST.outcomes[0])');
  assert.doesNotMatch(detail(none), /Criteria/u);
  assert.doesNotMatch(detail(none), /named the criteria/u);
  assert.match(detail(none), /No result was named \(only a dependency update\)\./u);
  assert.match(detail(partial), /The agent that built the change named the criteria\./u);
  const withdrawn = evidenceModel(
    testRecord([{ ...result, state: 'dropped', by: null, reason: 'superseded' }], {
      request: true,
    }),
    now,
    'no_criteria',
  );
  assert.doesNotMatch(detail(withdrawn), /compared the criteria/u);
  assert.match(detail(withdrawn), /Dropped: superseded/u);
});
