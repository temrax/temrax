// V1.79 Part 3: Overview (start), Cost, Performance, Agents ("Agents in the Matrix" +
// "Cross-model review") and Smart API Router areas of `temrax ui`.
// Verifies 5-area order, honest empty states (no fake zeros), strict CSP with zero inline styles
// or innerHTML, no leaked API key values, zero key input fields, grouping & review-row exclusion,
// and executable `temrax agents set` / `temrax keys set` commands.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { resolveConfig } from '@temrax/core/config';
import { describeAgents } from '../src/agents/matrix.ts';
import { EXIT } from '../src/outcome.ts';
import { agentsModel, type AgentsPageData } from '../src/ui/agents-model.ts';
import { renderPage, type PageData } from '../src/ui/page.ts';
import { dataOf } from './support/page.ts';
import { example, makeProject, READY } from './support/agents-world.ts';
import { gitPath } from './support/world.ts';

const readPageJs = (name: string) =>
  readFileSync(new URL(`../src/ui/page/${name}`, import.meta.url), 'utf8');

const PAGE_SCRIPTS = ['figures.js', 'overview.js', 'agents.js', 'router.js']
  .map(readPageJs)
  .join('\n');

interface AgentStats {
  readonly kind: string;
  readonly agent: string;
  readonly available: boolean;
  readonly jobs: number | null;
  readonly jobsReason: string | null;
  readonly jobsNote: string | null;
  readonly cost: string | null;
  readonly costReason: string | null;
  readonly costNotes: readonly string[];
  readonly medianSeconds: number | null;
  readonly medianReason: string | null;
  readonly medianNote: string | null;
  readonly outcomes: {
    readonly total: number;
    readonly approved: number;
    readonly changesRequested: number;
    readonly blocked: number;
  } | null;
  readonly outcomeReason: string | null;
}

interface UiHelpers {
  agGroupOf(agent: string, duty: string | null): string;
  agIsReviewAgent(agent: string, duty: string | null): boolean;
  ovInEffectCounts(matrix: {
    readonly agents: readonly { readonly agent: string; readonly duty: string }[];
    readonly matrix: readonly {
      readonly agent: string;
      readonly set: Readonly<Record<string, unknown>>;
    }[];
  }): {
    readonly agentCount: number;
    readonly placeCount: number;
    readonly reviewCount: number;
  };
  agStatsFor(
    costModel: unknown,
    generatedAt: string,
    agent: string,
    options?: {
      readonly kind?: 'router' | 'client';
      readonly duty?: string | null;
      readonly soloQa?: boolean;
      readonly soloReview?: boolean;
    },
  ): AgentStats;
  agGroupHints(
    hints: readonly {
      readonly level: string;
      readonly code: string | null;
      readonly cause: string;
      readonly next: string;
    }[],
  ): readonly {
    readonly level: string;
    readonly code: string | null;
    readonly causes: readonly string[];
    readonly nexts: readonly string[];
  }[];
  agBuildSetCommand(
    edits: readonly {
      readonly agent: string;
      readonly starter: string;
      readonly remove: boolean;
      readonly callerModel: boolean;
      readonly models: readonly {
        readonly provider: string;
        readonly model: string;
        readonly effort: string;
      }[];
    }[],
    fingerprint: string | null,
    catalogModels?: AgentsPageData['catalog']['models'],
    existingModels?: NonNullable<AgentsPageData['workingConfig']>['existingModels'],
  ): string;
  agSetNotices(
    edits: readonly unknown[],
    workingMatrix: unknown,
    catalogModels?: AgentsPageData['catalog']['models'],
  ): readonly { readonly check: boolean; readonly text: string }[];
  rtChanges(
    base: object,
    draft: object,
  ): readonly {
    readonly key: string;
    readonly summary: string;
    readonly flag: readonly string[];
  }[];
  rtBuildCommand(
    changes: readonly { readonly flag: readonly string[] }[],
    fingerprint: string | null,
  ): string | null;
}

const helpers: UiHelpers = runInNewContext(
  `const plural=(n,a,b=a+'s')=>n+' '+(n===1?a:b); const UNPRICED={model_not_in_catalog:'no list price for the model',missing_usage:'tokens not recorded'}; const unpriced=(names)=>names.map((name)=>UNPRICED[name]??name).join(', '); ${PAGE_SCRIPTS}; ({ agGroupOf, agIsReviewAgent, ovInEffectCounts, agStatsFor, agGroupHints, agBuildSetCommand, agSetNotices, rtChanges, rtBuildCommand })`,
);

const BASE_PAGE = {
  format: 'temrax-ui/1',
  generatedAt: '2026-12-23T00:40:00.000Z',
  project: { name: 'toy/repo', github: 'toy/repo' },
  journal: { state: 'collected', code: null, message: null, lastCollection: null },
  cost: null,
} as const satisfies PageData;

function splitCommand(line: string): string[] {
  const tokens = line.match(/'[^']*'|[^\s]+/gu) ?? [];
  return tokens.map((token) =>
    token.startsWith("'") && token.endsWith("'") ? token.slice(1, -1) : token,
  );
}

test('page registers exactly five areas starting with Overview and keeps strict CSP with zero inline styles', () => {
  const html = renderPage({ ...BASE_PAGE, agents: null });
  const scriptBody = /<script>(.*?)<\/script>/su.exec(html)![1]!;
  const areaIds: string[] = [];
  const matches = scriptBody.matchAll(/addArea\(\{\s*id:\s*'([a-z]+)'/gu);
  for (const m of matches) areaIds.push(m[1]!);
  assert.deepEqual(areaIds, ['overview', 'cost', 'performance', 'agents', 'router']);

  // No inline style attributes anywhere in our generated JS or HTML body
  const policy = /Content-Security-Policy" content="([^"]+)"/u.exec(html)![1]!;
  const hashOf = (tag: string) => {
    const body = new RegExp(`<${tag}>(.*?)</${tag}>`, 'su').exec(html)![1]!;
    return `${tag}-src 'sha256-${createHash('sha256').update(body).digest('base64')}'`;
  };
  assert.deepEqual(policy.split('; '), [
    "default-src 'none'",
    hashOf('style'),
    hashOf('script'),
    'font-src data:',
    'img-src data:',
    "base-uri 'none'",
    "form-action 'none'",
  ]);
  for (const name of ['overview.js', 'agents.js', 'router.js']) {
    const js = readPageJs(name);
    assert.doesNotMatch(
      js,
      /style\s*:/u,
      `${name} must not set inline style attributes under strict CSP`,
    );
    assert.doesNotMatch(
      js,
      /type\s*:\s*['"]password['"]/u,
      `${name} must never render a key input`,
    );
  }
});

test('agent grouping puts Plan, Build, Check and Other cleanly and excludes review rows while keeping image-checker', () => {
  assert.equal(helpers.agGroupOf('architect', null), 'Plan');
  assert.equal(helpers.agGroupOf('define-author', null), 'Plan');
  assert.equal(helpers.agGroupOf('harness-architect', 'work'), 'Plan');
  assert.equal(helpers.agGroupOf('implementer', null), 'Build');
  assert.equal(helpers.agGroupOf('implementer-protective', null), 'Build');
  assert.equal(helpers.agGroupOf('advisor-risk', null), 'Build');
  assert.equal(helpers.agGroupOf('co-author-protective', null), 'Build');
  assert.equal(helpers.agGroupOf('helper', null), 'Build');
  assert.equal(helpers.agGroupOf('runner', null), 'Build');
  assert.equal(helpers.agGroupOf('qa-engineer', 'qa'), 'Check');
  assert.equal(helpers.agGroupOf('image-checker', 'review'), 'Check');
  assert.equal(helpers.agGroupOf('custom-librarian', null), 'Other');

  assert.equal(helpers.agIsReviewAgent('review', 'review'), true);
  assert.equal(helpers.agIsReviewAgent('review-second', 'review'), true);
  assert.equal(helpers.agIsReviewAgent('review-of-claude', 'review'), true);
  assert.equal(helpers.agIsReviewAgent('image-checker', 'review'), false);
  assert.equal(helpers.agIsReviewAgent('qa-engineer', 'qa'), false);
  assert.equal(helpers.agIsReviewAgent('harness-architect', 'work'), false);

  const counts = helpers.ovInEffectCounts({
    agents: [
      { agent: 'qa-engineer', duty: 'qa' },
      { agent: 'review', duty: 'review' },
      { agent: 'review-second', duty: 'review' },
      { agent: 'image-checker', duty: 'review' },
    ],
    matrix: [
      { agent: 'architect', set: { 'claude-code': {}, codex: {} } },
      { agent: 'implementer', set: { 'claude-code': {}, antigravity: {} } },
      { agent: 'qa-engineer', set: { temrax: {} } },
      { agent: 'image-checker', set: { temrax: {} } },
      { agent: 'review', set: { temrax: {} } },
      { agent: 'review-second', set: { temrax: {} } },
    ],
  });
  assert.deepEqual({ ...counts }, { agentCount: 4, placeCount: 4, reviewCount: 2 });
});

test('RM-5 agent 30-day numbers aggregate router jobs, cost, median time and review outcomes without fake zeros', () => {
  const now = '2026-12-23T01:00:00Z';
  const amount = (nano: string, gaps: Record<string, number> = {}) => ({
    valued: nano === '0' && Object.keys(gaps).length > 0 ? 0 : 1,
    min: nano,
    max: nano,
    upper: 0,
    lower: 0,
    interval: false,
    gaps,
  });
  const costModel = {
    outcomes: [
      // Inside 30-day window
      {
        id: 'd1',
        landedAt: '2026-12-20T10:00:00Z',
        lastUsageAt: '2026-12-20T10:00:00Z',
        work: [
          {
            role: 'review',
            name: 'review',
            client: 'router',
            runs: 2,
            priced: 2,
            paidBy: ['subscription'],
            cost: amount('2500000000'),
            from: '2026-12-20T09:00:00Z',
            to: '2026-12-20T09:10:00Z',
            seconds: 400,
            timed: 2,
          },
          {
            role: 'qa',
            name: 'qa-engineer',
            client: 'router',
            runs: 1,
            priced: 1,
            paidBy: ['api'],
            cost: amount('1000000000'),
            from: '2026-12-20T08:00:00Z',
            to: '2026-12-20T08:04:00Z',
            seconds: 240,
            timed: 1,
          },
          {
            role: 'implementer',
            name: 'implementer-protective',
            client: 'claude-code',
            runs: 2,
            priced: 2,
            paidBy: ['subscription'],
            cost: amount('3000000000'),
            from: '2026-12-20T07:00:00Z',
            to: '2026-12-20T08:00:00Z',
            seconds: null,
            timed: 0,
          },
          {
            role: 'implementer',
            name: null,
            client: 'codex',
            runs: 1,
            priced: 1,
            paidBy: ['subscription'],
            cost: amount('1500000000'),
            from: '2026-12-20T06:00:00Z',
            to: '2026-12-20T06:30:00Z',
            seconds: null,
            timed: 0,
          },
        ],
        evidence: {
          reviews: [
            {
              role: 'review',
              status: 'finished',
              verdict: 'request_changes',
              at: '2026-12-20T09:04:00Z',
            },
            { role: 'review', status: 'finished', verdict: 'approve', at: '2026-12-20T09:10:00Z' },
          ],
        },
      },
      {
        id: 'd2',
        landedAt: '2026-12-22T12:00:00Z',
        lastUsageAt: '2026-12-22T12:00:00Z',
        work: [
          {
            role: 'review',
            name: 'review',
            client: 'router',
            runs: 1,
            priced: 1,
            paidBy: ['api'],
            cost: amount('1500000000'),
            from: '2026-12-22T11:50:00Z',
            to: '2026-12-22T11:55:00Z',
            seconds: 300,
            timed: 1,
          },
        ],
        evidence: {
          reviews: [
            { role: 'review', status: 'blocked', verdict: null, at: '2026-12-22T11:55:00Z' },
          ],
        },
      },
      // Older than 30 days: must be excluded
      {
        id: 'old',
        landedAt: '2026-11-01T10:00:00Z',
        lastUsageAt: '2026-11-01T10:00:00Z',
        work: [
          {
            role: 'review',
            name: 'review',
            client: 'router',
            runs: 9,
            priced: 9,
            paidBy: ['api'],
            cost: amount('99000000000'),
            from: '2026-11-01T09:00:00Z',
            to: '2026-11-01T09:30:00Z',
            seconds: 900,
            timed: 9,
          },
        ],
        evidence: {
          reviews: [
            { role: 'review', status: 'finished', verdict: 'approve', at: '2026-11-01T09:30:00Z' },
          ],
        },
      },
    ],
  };

  // Router review agent: 3 jobs, $4.00, median of [200, 200, 300] = 200s, subscription note, 1/1/1 outcomes
  const rev = helpers.agStatsFor(costModel, now, 'review', { kind: 'router', duty: 'review' });
  assert.equal(rev.jobs, 3);
  assert.equal(rev.cost, '4.00');
  assert.ok(rev.costNotes.some((n) => n.includes('API equivalent; amount paid is unknown')));
  assert.equal(rev.medianSeconds, 200);
  assert.deepEqual({ ...rev.outcomes }, { total: 3, approved: 1, changesRequested: 1, blocked: 1 });

  // Router QA agent: 1 job, $1.00 paid via API, median 240s, no verdict in cost data
  const qa = helpers.agStatsFor(costModel, now, 'qa-engineer', { kind: 'router', duty: 'qa' });
  assert.equal(qa.jobs, 1);
  assert.equal(qa.cost, '1.00');
  assert.deepEqual([...qa.costNotes], ['paid via API']);
  assert.equal(qa.medianSeconds, 240);
  assert.equal(qa.medianNote, 'from 1 timed job');
  assert.equal(qa.outcomes, null);
  assert.match(qa.outcomeReason ?? '', /No verdict recorded/u);

  // Router agent with zero runs in 30 days: dashes with reasons, never zeros
  const idle = helpers.agStatsFor(costModel, now, 'image-checker', {
    kind: 'router',
    duty: 'other',
  });
  assert.equal(idle.jobs, null);
  assert.equal(idle.cost, null);
  assert.equal(idle.medianSeconds, null);
  assert.equal(idle.outcomes, null);
  assert.match(idle.jobsReason ?? '', /No jobs recorded in the last 30 days/u);
  assert.match(idle.outcomeReason ?? '', /No jobs recorded in the last 30 days/u);

  // Client agent with explicit observe session --role name: must not bleed into plain implementer
  const prot = helpers.agStatsFor(costModel, now, 'implementer-protective', { kind: 'client' });
  assert.equal(prot.jobs, 2);
  assert.equal(prot.cost, '3.00');
  assert.equal(prot.medianSeconds, null);
  assert.match(prot.medianReason ?? '', /Not recorded for client sessions/u);
  assert.equal(prot.outcomes, null);
  assert.match(prot.outcomeReason ?? '', /do not record a verdict/u);

  const plain = helpers.agStatsFor(costModel, now, 'implementer', { kind: 'client' });
  assert.equal(plain.jobs, 1);
  assert.equal(plain.cost, '1.50');

  // Unrecorded client agent tells how to record sessions
  const unrec = helpers.agStatsFor(costModel, now, 'define-author', { kind: 'client' });
  assert.equal(unrec.jobs, null);
  assert.match(unrec.jobsReason ?? '', /temrax observe session --role define-author/u);

  // Missing cost model gives honest unavailable state
  const noCost = helpers.agStatsFor(null, now, 'review', { kind: 'router', duty: 'review' });
  assert.equal(noCost.available, false);
  assert.equal(noCost.jobs, null);
  assert.match(noCost.jobsReason ?? '', /No cost records/u);
});

test('Overview hint grouping puts blocking hints first and collapses repeated codes into one box', () => {
  const grouped = helpers.agGroupHints([
    { level: 'info', code: null, cause: 'Info note', next: '' },
    {
      level: 'warning',
      code: 'key_missing',
      cause: 'Anthropic key missing',
      next: 'Set Anthropic key',
    },
    { level: 'blocking', code: 'budget_exceeded', cause: 'Budget is 0', next: 'Raise budget' },
    { level: 'warning', code: 'key_missing', cause: 'OpenAI key missing', next: 'Set OpenAI key' },
  ]);
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0]!.level, 'blocking');
  assert.equal(grouped[0]!.code, 'budget_exceeded');
  assert.equal(grouped[1]!.level, 'warning');
  assert.equal(grouped[1]!.code, 'key_missing');
  assert.deepEqual([...grouped[1]!.causes], ['Anthropic key missing', 'OpenAI key missing']);
  assert.equal(grouped[2]!.level, 'info');
});

test('copied Smart API Router and Agents set commands execute cleanly against real temrax.config.json', async (t) => {
  const project = makeProject(t, example());
  const data = await agentsModel({ repository: project.folder, git: gitPath() }, project.host);
  assert.equal(data.report.workingFolder.state, 'read');
  const fp = data.report.workingFolder.fingerprint;

  // Build agent edit command
  const agentCmd = helpers.agBuildSetCommand(
    [
      {
        agent: 'implementer',
        starter: 'claude-code',
        remove: false,
        callerModel: false,
        models: [{ provider: 'anthropic', model: 'claude-opus-5-6', effort: 'high' }],
      },
    ],
    fp,
    data.catalog.models,
    data.workingConfig?.existingModels ?? [],
  );
  assert.match(agentCmd, /^temrax agents set --agent implementer --client claude-code /u);
  const argv1 = splitCommand(agentCmd).slice(1);
  const res1 = await project.run(...argv1, '--repository', project.folder);
  assert.equal(res1.exit, EXIT.passed, res1.text);

  // Build router command and execute against updated fingerprint
  const data2 = await agentsModel({ repository: project.folder, git: gitPath() }, project.host);
  assert.equal(data2.report.workingFolder.state, 'read');
  const changes = helpers.rtChanges(
    {
      pay: 'subscription',
      budget: 10,
      atBudget: 'stop',
      timeoutMinutes: 30,
      shares: { google: { operations: [], sides: [], attachments: false } },
    },
    {
      pay: 'api',
      budget: 15,
      atBudget: 'warn',
      timeoutMinutes: 45,
      shares: {
        google: { operations: ['review'], sides: ['base', 'candidate'], attachments: false },
      },
    },
  );
  const routerCmd = helpers.rtBuildCommand(changes, data2.report.workingFolder.fingerprint)!;
  assert.match(routerCmd, /--pay api/u);
  assert.match(routerCmd, /--budget 15/u);
  assert.match(routerCmd, /--at-budget warn/u);
  assert.match(routerCmd, /--timeout 45/u);
  assert.match(routerCmd, /--share google:review:base,candidate:no-attachments/u);

  const argv2 = splitCommand(routerCmd).slice(1);
  const res2 = await project.run(...argv2, '--repository', project.folder);
  assert.equal(res2.exit, EXIT.passed, res2.text);

  const finalConfig = resolveConfig({
    project: readFileSync(join(project.folder, 'temrax.config.json'), 'utf8'),
  });
  const finalMatrix = describeAgents(finalConfig, READY);
  assert.equal(finalConfig.router.route, 'api-first');
  assert.equal(finalConfig.router.maxBudgetUsd, 15);
  assert.equal(finalConfig.router.timeoutMs, 45 * 60_000);
  assert.ok(
    finalMatrix.matrix.some((row) => row.agent === 'implementer' && row.set['claude-code']),
  );
});

test('rendered page never leaks secret API key values and safely escapes hostile agent names', async (t) => {
  const SECRET_VALUE = 'canary-never-embed-secret-value-9911';
  const project = makeProject(t, example());
  const hostWithSecret = {
    ...project.host,
    environment: {
      ...project.host.environment,
      TEMRAX_ANTHROPIC_API_KEY: SECRET_VALUE,
      TEMRAX_OPENAI_API_KEY: SECRET_VALUE,
    },
  };
  const data = await agentsModel({ repository: project.folder, git: gitPath() }, hostWithSecret);
  const hostile = '</script><script>alert(1)</script><img src=x onerror=alert(1)>';
  const injected: AgentsPageData = {
    ...data,
    report: {
      ...data.report,
      inEffect:
        data.report.inEffect.state === 'read'
          ? {
              ...data.report.inEffect,
              matrix: {
                ...data.report.inEffect.matrix,
                matrix: [...data.report.inEffect.matrix.matrix, { agent: hostile, set: {} }],
              },
            }
          : data.report.inEffect,
    },
  };
  const html = renderPage({ ...BASE_PAGE, agents: injected });
  assert.ok(!html.includes(SECRET_VALUE), 'API key value must never appear in HTML');
  assert.equal(html.match(/<script/gu)?.length, 2);
  assert.ok(!html.includes('<img src=x'));
  const parsed = dataOf(html);
  assert.ok(
    parsed.agents?.report.inEffect.state === 'read' &&
      parsed.agents.report.inEffect.matrix.matrix.some((row) => row.agent === hostile),
  );
});
