// Offline GitHub answers. The oracle observes requests at the HTTP and personal CLI boundaries.
// Only the external secret scanner is stubbed. Both raw and rendered inputs use the real list.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { GitleaksBatch } from '../../.githooks/lib/gitleaks.ts';
import { checkedCommand, hostSeams, type GhSeams } from '../checked-gh.ts';
import {
  checkGateStage,
  gateArguments,
  LauncherRefusal,
  parseOptions,
  preliminaryArguments,
  type LauncherSeams,
} from '../pinned-gate.ts';
import { LISTED_WORD, testSearchList } from './support/search-list.ts';

const team = {
  schemaVersion: 5,
  operation: { mode: 'team' },
  delivery: {
    stages: [
      {
        component: 'queue-gate',
        stage: 'required',
        date: '2026-01-01',
        evidence: 'server check',
        decision: 'require the server gate',
      },
    ],
  },
  mergeGovernance: { approvers: ['example-owner'] },
};

const root = mkdtempSync(join(tmpdir(), 'app-client-'));
after(() => {
  mock.restoreAll();
  rmSync(root, { recursive: true, force: true });
});
mock.method(GitleaksBatch.prototype, 'scan', () => []);
const list = testSearchList(join(root, 'lists'));
const signing = join(root, 'disposable');
const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ format: 'pem', type: 'pkcs1' })
  .toString();
writeFileSync(signing, pem);
const body = join(root, 'body.md');
writeFileSync(body, 'Small change.');
const app = ['--github-app-id', '31', '--github-app-key', signing];
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const draft = [
  'pr',
  'create',
  '--draft',
  '--title',
  'One change',
  '--body-file',
  body,
  '--head',
  'topic',
];
const ready = ['pr', 'ready', '7'];
const submit = ['pr', 'submit', '7', '--expected-head', head];
const launcher = [
  '--pull-request',
  '7',
  '--expected-head',
  head,
  '--repository',
  root,
  '--contract',
  body,
  '--green',
  'c'.repeat(64),
  '--tool',
  root,
];
const grant = 'disposable.installation-grant';
const actor = 'sample-app[bot]';
const installation = { app_id: 31, app_slug: 'sample-app', id: 45, suspended_at: null };
const issued = { token: grant, expires_at: '2099-01-01T00:00:00Z' };
const nodeId = 'PR_example';
const repository = 'org/project';
const ci = {
  id: 22,
  run_number: 3,
  event: 'pull_request',
  path: '.github/workflows/ci.yml',
  head_sha: head,
  head_branch: 'topic',
  head_repository: { full_name: repository },
  pull_requests: [{ number: 7 }],
  status: 'completed',
  html_url: 'https://github.com/org/project/actions/runs/22',
};
const poison = [signing, pem, grant].join(' ');

interface Scenario {
  lookup?: object;
  issued?: object;
  viewer?: string;
  recheck?: string;
  rendered?: string;
  draft?: boolean;
  head?: string;
  gated?: boolean;
  red?: boolean;
  requiredRed?: boolean;
  failAt?: string;
  ghExit?: number;
}

function fixture(scenario: Scenario = {}) {
  const calls: string[] = [];
  const writes: string[] = [];
  const output: string[] = [];
  const faults: string[] = [];
  const sensitive = [signing, JSON.stringify(signing).slice(1, -1), pem.split('\n')[1]!, grant];
  const inspect = (value: string) => {
    for (const secret of sensitive) if (value.includes(secret)) faults.push('sensitive output');
  };
  const pull = {
    id: nodeId,
    headRefOid: scenario.head ?? head,
    baseRefName: 'main',
    headRefName: 'topic',
    headRepository: { nameWithOwner: repository },
    state: 'OPEN',
    isDraft: scenario.draft ?? false,
    mergeQueueEntry: null,
    baseRef: {
      target: {
        oid: base,
        file: scenario.gated
          ? {
              object: {
                text: JSON.stringify(team),
                isTruncated: false,
              },
            }
          : null,
      },
    },
  };
  let viewerReads = 0;
  const transport: NonNullable<GhSeams['transport']> = async (url, init) => {
    const headers = new Headers(init.headers);
    const authorization = headers.get('authorization');
    headers.delete('authorization');
    const endpoint = url.replace('https://api.github.com', '');
    const data = JSON.parse(String(init.body ?? '{}'));
    const action =
      endpoint === '/graphql'
        ? (String(data.query).match(
            /viewer|markPullRequestReadyForReview|enqueuePullRequest|pullRequest/,
          )?.[0] ?? 'unknown')
        : endpoint;
    calls.push(action);
    if (!url.startsWith('https://api.github.com/') || init.redirect !== 'error')
      faults.push('unsafe transport');
    inspect(url + String(init.body) + JSON.stringify([...headers]));
    if (
      action === '/repos/org/project/installation' ||
      action === '/app/installations/45/access_tokens'
    ) {
      if (!authorization?.startsWith('Bearer ey')) faults.push('missing signature');
      else sensitive.push(authorization.slice(7));
    } else if (authorization !== 'Bearer ' + grant) faults.push('wrong grant');
    if (scenario.failAt === action) throw new Error(poison);
    switch (action) {
      case '/repos/org/project/installation':
        return Response.json(scenario.lookup ?? installation);
      case '/app/installations/45/access_tokens':
        if (JSON.stringify(data) !== '{"repositories":["project"]}') faults.push('wrong scope');
        return Response.json(scenario.issued ?? issued, { status: 201 });
      case 'viewer':
        return Response.json({
          data: {
            viewer: {
              login:
                viewerReads++ === 0
                  ? (scenario.viewer ?? actor)
                  : (scenario.recheck ?? scenario.viewer ?? actor),
            },
          },
        });
      case '/user':
        return Response.json({ login: actor });
      case '/markdown':
        if (data.mode !== 'gfm' || data.context !== repository) faults.push('render context');
        return new Response('<p>' + (scenario.rendered ?? data.text) + '</p>', {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      case '/repos/org/project/pulls':
        writes.push('draft');
        if (
          !data.draft ||
          data.title !== 'One change' ||
          data.head !== 'topic' ||
          data.base !== 'main' ||
          data.body !== 'Small change.'
        )
          faults.push('wrong draft');
        return Response.json({ number: 7, draft: true, message: poison }, { status: 201 });
      case 'pullRequest':
        if (
          data.variables.owner !== 'org' ||
          data.variables.name !== 'project' ||
          data.variables.number !== 7
        )
          faults.push('wrong pull');
        return Response.json({ data: { repository: { pullRequest: pull } } });
      case 'markPullRequestReadyForReview':
        writes.push('ready');
        if (data.variables.id !== nodeId) faults.push('wrong ready');
        return Response.json({
          data: { markPullRequestReadyForReview: { pullRequest: { id: nodeId, isDraft: false } } },
        });
      case '/repos/org/project/actions/workflows/ci.yml/runs?event=pull_request&head_sha=' +
        head +
        '&per_page=100':
        return Response.json({
          total_count: 1,
          workflow_runs: [{ ...ci, html_url: ci.html_url + '?echo=' + poison }],
        });
      case '/repos/org/project/actions/runs/22/jobs?filter=latest&per_page=100':
        return Response.json({
          total_count: 1,
          jobs: [
            { name: 'ci-gate', status: 'completed', conclusion: scenario.red ? poison : 'success' },
          ],
        });
      case '/repos/org/project/rules/branches/main?per_page=100':
        return Response.json([
          {
            type: 'workflows',
            parameters: {
              workflows: [
                {
                  path: '.github/workflows/queue-gate.yml',
                  repository_id: 19,
                  ref: 'refs/heads/main',
                },
              ],
            },
          },
        ]);
      case '/repos/org/project':
        return Response.json({ id: 19 });
      case '/repos/org/project/actions/runs?event=pull_request&head_sha=' + head + '&per_page=100':
        return Response.json({
          total_count: 1,
          workflow_runs: [
            {
              ...ci,
              id: 25,
              path: '.github/workflows/queue-gate.yml',
              workflow_id: 41,
              workflow_url:
                'https://api.github.com/repos/org/project/actions/required_workflows/41',
            },
          ],
        });
      case '/repos/org/project/actions/runs/25/jobs?filter=latest&per_page=100':
        return Response.json({
          total_count: 1,
          jobs: [
            {
              name: 'queue-gate',
              status: 'completed',
              conclusion: scenario.requiredRed ? 'failure' : 'success',
            },
          ],
        });
      case 'enqueuePullRequest':
        writes.push('enqueue');
        if (
          data.variables.id !== nodeId ||
          !/expectedHeadOid:\s*\$head\b/u.test(data.query) ||
          data.variables.head !== head
        )
          faults.push('unbound head');
        return Response.json({
          data: { enqueuePullRequest: { mergeQueueEntry: { id: 'entry' } } },
        });
      default:
        faults.push('unexpected request');
        return new Response(poison, { status: 403 });
    }
  };
  const unexpected = (): never => {
    faults.push('personal read');
    throw new Error('unexpected personal read');
  };
  const seams: GhSeams = {
    ...hostSeams(list),
    workingFolder: root,
    transport,
    readTarget: () => ({ host: 'github.com', repository }),
    renderMarkdown: (text) => '<p>' + (scenario.rendered ?? text) + '</p>',
    runGh(args) {
      inspect(args.join(' '));
      if (!args.includes('--repo=github.com/org/project')) faults.push('personal target');
      if (args.includes('--draft')) {
        const file = args.find((word) => word.startsWith('--body-file='))!.split('=')[1]!;
        if (readFileSync(join(root, file), 'utf8') !== 'Small change.')
          faults.push('personal body');
      }
      writes.push('gh ' + args[1]);
      return scenario.ghExit ?? 0;
    },
    readMergingAccount: unexpected,
    readSubmitState: unexpected,
    readRunJobs: unexpected,
    readAdmissionRuns: unexpected,
    readActiveRules: unexpected,
    readRepository: unexpected,
    readPullRequestRuns: unexpected,
    runGhForAnswer: unexpected,
    sleep: unexpected,
    say: (line) => output.push(line),
  };
  async function run(operation: () => Promise<number>) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      output.push(error.stack ?? error.message, JSON.stringify(error));
      if (
        !(error instanceof LauncherRefusal) &&
        !['CommandRefused', 'HookBlocked'].includes(error.name)
      )
        faults.push('unexpected error');
      return -1;
    } finally {
      output.forEach(inspect);
    }
  }
  return {
    calls,
    writes,
    faults,
    output,
    seams,
    run,
    check: (args: string[], command = checkedCommand) => run(() => command(args, list, seams)),
  };
}
test('draft and ready use the selected actor, with raw and rendered refusals before posting', async () => {
  for (const options of [[], app]) {
    const person = options.length === 0;
    for (const [args, scenario, status, writes] of [
      [draft, {}, 0, [person ? 'gh create' : 'draft']],
      [draft, { rendered: LISTED_WORD }, 1, []],
      [draft.map((word) => (word === 'One change' ? LISTED_WORD : word)), {}, 1, []],
      [ready, { draft: true }, 0, [person ? 'gh ready' : 'ready']],
      [ready, { draft: false, ghExit: 1 }, person ? 1 : -1, person ? ['gh ready'] : []],
    ] as const) {
      const f = fixture(scenario);
      assert.equal(await f.check([...args, ...options]), status);
      assert.deepEqual(f.faults, []);
      assert.deepEqual(f.writes, writes);
      if (person) assert.deepEqual(f.calls, []);
      else if (args === draft && status === 0)
        assert.equal(f.calls.filter((call) => call === '/markdown').length, 3);
    }
  }
});

test('partial, ambiguous and invalid actor options and merge overrides never reach the network', async () => {
  for (const options of [
    app.slice(0, 2),
    app.slice(2),
    [...app, ...app],
    [...app, '--gh', root],
    [...app.slice(0, 3), 'relative'],
    app.map((word) => (word === '31' ? '0' : word)),
    [...app, '--admin'],
    [...app, '--auto'],
  ]) {
    const f = fixture();
    assert.equal(await f.check([...submit, ...options]), -1);
    assert.equal(
      await f.run(async () => {
        parseOptions([...launcher, ...options]);
        return 0;
      }),
      -1,
    );
    assert.deepEqual([f.calls, f.writes, f.faults], [[], [], []]);
  }
  for (const options of [[], app]) {
    const f = fixture();
    assert.equal(
      await f.check([
        ...draft.map((word) => (word === 'One change' ? '[skip ci]' : word)),
        ...options,
      ]),
      -1,
    );
    assert.deepEqual([f.calls, f.writes, f.faults], [[], [], []]);
  }
});

test('only a live installation and matching viewer can ready or enqueue the checked head', async () => {
  for (const scenario of [
    { viewer: 'sample-app' },
    { viewer: 'other[bot]' },
    { recheck: 'other[bot]' },
    { lookup: { ...installation, app_slug: 'other' } },
    { lookup: { ...installation, app_id: 32 } },
    { issued: { ...issued, expires_at: '2000-01-01T00:00:00Z' } },
    { issued: {} },
    { head: base },
    { gated: true },
    { lookup: { ...installation, app_slug: LISTED_WORD }, viewer: LISTED_WORD + '[bot]' },
  ]) {
    const f = fixture({ draft: true, ...scenario });
    assert.notEqual(await f.check([...submit, ...app]), 0);
    assert.deepEqual([f.writes, f.faults], [[], []]);
  }
  const f = fixture({ draft: true });
  assert.equal(await f.check([...submit, ...app]), 0);
  assert.deepEqual(f.writes, ['ready', 'enqueue']);
  assert.equal(f.calls.filter((call) => call === 'viewer').length, 2);
  assert.deepEqual(f.faults, []);
});

test('installation, rendering, admission and write failures never echo credentials', async () => {
  for (const [args, scenario] of [
    [submit, { red: true }],
    [submit, { requiredRed: true }],
    [submit, { failAt: '/repos/org/project/installation' }],
    [submit, { failAt: '/app/installations/45/access_tokens' }],
    [submit, { failAt: 'viewer' }],
    [submit, { failAt: 'pullRequest' }],
    [submit, { failAt: 'enqueuePullRequest' }],
    [draft, { failAt: '/markdown' }],
    [draft, { failAt: '/repos/org/project/pulls' }],
    [ready, { draft: true, failAt: 'markPullRequestReadyForReview' }],
  ] as const) {
    const f = fixture(scenario);
    assert.equal(await f.check([...args, ...app]), -1);
    assert.deepEqual([f.writes, f.faults], [[], []]);
  }
  const f = fixture();
  assert.equal(await f.check([...submit, ...app.slice(0, 3), signing + '-absent']), -1);
  assert.deepEqual([f.calls, f.writes, f.faults], [[], [], []]);
});

// Each load has a unique URL. Only the in-memory TypeScript source of that module changes.
async function variant(file: string, label: string, edits: readonly [string, string][]) {
  const url = new URL('../' + file + '.ts?' + label, import.meta.url);
  let source = readFileSync(url, 'utf8');
  for (const [from, to] of edits) {
    assert.equal(source.split(from).length, 2, from);
    source = source.replace(from, () => to);
  }
  const hooks = registerHooks({
    load(specifier, context, next) {
      if (specifier !== url.href) return next(specifier, context);
      return { format: 'module-typescript', shortCircuit: true, source };
    },
  });
  try {
    return await import(url.href);
  } finally {
    hooks.deregister();
  }
}

test('the wire oracle rejects the user endpoint, an unchecked publication and an unbound enqueue', async () => {
  for (const [label, from, to, args, scenario] of [
    [
      'user',
      'session.currentAccount()',
      "rest('/user').then(text => JSON.parse(text).login)",
      submit,
      {},
    ],
    [
      'text',
      'if (hits.length) return reportFindings',
      'if (!app && hits.length) return reportFindings',
      draft,
      { rendered: LISTED_WORD },
    ],
    ['head', ', expectedHeadOid: $head', '', submit, {}],
  ] as const) {
    const mutant: typeof import('../checked-gh.ts') = await variant('checked-gh', label, [
      [from, to],
    ]);
    const observe = async (command: typeof checkedCommand) => {
      const f = fixture(scenario);
      const status = await f.check([...args, ...app], command);
      return { status, user: f.calls.includes('/user'), writes: f.writes, faults: f.faults };
    };
    const good = await observe(checkedCommand);
    assert.deepEqual(good, {
      status: label === 'text' ? 1 : 0,
      user: false,
      writes: label === 'text' ? [] : ['enqueue'],
      faults: [],
    });
    const changed = await observe(mutant.checkedCommand);
    assert.equal(changed.status, 0);
    if (label === 'user') assert.equal(changed.user, true);
    if (label === 'text') assert.deepEqual(changed.writes, ['draft']);
    if (label === 'head') assert.deepEqual(changed.faults, ['unbound head']);
  }
});
test('the team preset takes the required server path and refuses an ineffective queue', () => {
  assert.doesNotThrow(() => checkGateStage(team));
  assert.throws(() => checkGateStage({ ...team, delivery: { stages: [] } }), LauncherRefusal);
  assert.throws(
    () =>
      checkGateStage({
        ...team,
        mergeGovernance: { ...team.mergeGovernance, gate: { effectLevel: 'observing' } },
      }),
    LauncherRefusal,
  );
});

test('the app launcher requires a bound preliminary judgement before enqueue', async () => {
  const input = parseOptions([...launcher, ...app]);
  const prepared = { base, tool: root, pin: { tag: 'pin-1', commit: head }, recovery: null };
  assert.throws(() => gateArguments(input, prepared, repository), LauncherRefusal);
  const args = preliminaryArguments(input, prepared, repository);
  assert.ok(!args.includes('--gh') && args.slice(-4).every((word, i) => word === app[i]));
  // Stand in for local Git and the records store only. Exercise both platform reads,
  // the real preliminary binding and the launcher's stop, output and cleanup paths.
  const gate: typeof import('../pinned-gate.ts') = await variant('pinned-gate', 'recorded', [
    [
      'prepared = prepare(input, state, self, platform);',
      "prepared = {base:state.baseTip,tool:input.tool,queueGate:state.baseConfig?'required':'observing',pin:{tag:'pin-1',commit:state.head},recovery:null};",
    ],
    [
      'const published = publishRecords(',
      "const published = {publication:{status:'published'},runs:1}; if(false) publishRecords(",
    ],
    [
      'confirmation = checkConfirmation(',
      "confirmation = true ? {status:'confirmed'} : checkConfirmation(",
    ],
  ]);
  for (const scenario of [
    {},
    { recheck: 'wrong[bot]' },
    { head: base },
    { red: true },
    { stop: true },
    { observing: true },
    { failAt: 'enqueuePullRequest' },
  ]) {
    const f = fixture({ ...scenario, gated: !scenario.observing });
    let preliminary = 0;
    const seams: LauncherSeams = {
      ...f.seams,
      privateRoot: root,
      line: (value) => f.output.push(JSON.stringify(value)),
      runGate: () => assert.fail('plain gate'),
      runPreliminary(args) {
        preliminary++;
        if (args.includes('--gh') || !args.includes(signing)) f.faults.push('wrong actor');
        return {
          exit: 0,
          line: {
            command: 'gate',
            mode: 'preliminary',
            exit: 0,
            base,
            head,
            pullRequest: 7,
            queueGate: 'required',
            state: scenario.stop ? 'refused' : 'evidence_pending',
            detail: poison,
            reasons: [poison],
          },
        };
      },
    };
    const exit = await f.run(() => gate.launchCommand(input, list, seams, new Map()));
    const refused = scenario.recheck || scenario.head || scenario.red || scenario.observing;
    const success = !refused && !scenario.stop && !scenario.failAt;
    assert.equal(exit, scenario.observing ? 3 : success ? 0 : 2);
    assert.equal(preliminary, refused ? 0 : 1);
    assert.deepEqual(f.writes, success ? ['enqueue'] : []);
    assert.deepEqual(f.faults, []);
  }
});
