// The "Roles" area (`#/roles`) of `temrax ui`: embeds the whole role matrix without leaking keys,
// builds `temrax roles set` and `temrax roles apply` commands with marked notices before copying,
// and renders hostile role/branch/model names strictly as text under the page's CSP.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { resolveConfig } from '@temrax/core/config';
import { EXIT } from '../src/outcome.ts';
import { describeRoles } from '../src/roles/matrix.ts';
import { renderPage, type PageData } from '../src/ui/page.ts';
import { rolesModel, type RolesPageData } from '../src/ui/roles-model.ts';
import { dataOf } from './support/page.ts';
import { example, makeProject, READY } from './support/roles-world.ts';
import { gitPath } from './support/world.ts';

const ROLES_JS = readFileSync(new URL('../src/ui/page/roles.js', import.meta.url), 'utf8');

interface RolesPageHelpers {
  rmBuildSetCommand(
    edits: readonly {
      readonly role: string;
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
    catalogModels?: RolesPageData['catalog']['models'],
    existingModels?: NonNullable<RolesPageData['workingConfig']>['existingModels'],
  ): string;
  rmSetNotices(
    edits: readonly {
      readonly role: string;
      readonly starter: string;
      readonly remove: boolean;
      readonly callerModel: boolean;
      readonly models: readonly {
        readonly provider: string;
        readonly model: string;
        readonly effort: string;
      }[];
    }[],
    workingMatrix: unknown,
    catalogModels?: RolesPageData['catalog']['models'],
  ): readonly { readonly check: boolean; readonly kind: string; readonly text: string }[];
  rmBuildApplyCommand(choice: object, fingerprint: string | null): string;
  rmApplyNotices(
    choice: object,
    workingMatrix: unknown,
    workingConfig: unknown,
    catalogModels?: RolesPageData['catalog']['models'],
  ): readonly { readonly check: boolean; readonly kind: string; readonly text: string }[];
}

const helpers: RolesPageHelpers = runInNewContext(
  `${ROLES_JS};({ rmBuildSetCommand, rmSetNotices, rmBuildApplyCommand, rmApplyNotices })`,
);

const BASE_PAGE = {
  format: 'temrax-ui/1',
  generatedAt: '2026-12-22T23:00:00.000Z',
  project: { name: 'toy', github: null },
  journal: { state: 'collected', code: null, message: null, lastCollection: null },
  cost: null,
} as const satisfies PageData;

/** Split a generated single-line command with no spaces inside identifiers into CLI argv tokens. */
function splitCommand(line: string): string[] {
  const tokens = line.match(/'[^']*'|[^\s]+/gu) ?? [];
  return tokens.map((token) =>
    token.startsWith("'") && token.endsWith("'") ? token.slice(1, -1) : token,
  );
}

test('copied roles set command edits one client cell and one Temrax cell with a minimal diff', async (t) => {
  const full = {
    schemaVersion: 10,
    router: {
      route: 'subscription-only',
      assignments: [
        { role: 'qa-engineer', profiles: ['opus-max'] },
        { role: 'review-of-claude', profiles: ['astra-high', 'neon-xhigh'] },
        { role: 'review-of-sol', profiles: ['opus-high'] },
      ],
    },
    models: [
      {
        id: 'fable-high',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-fable-5-2',
        effort: 'high',
      },
      {
        id: 'opus-high',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-opus-5-6',
        effort: 'high',
      },
      {
        id: 'opus-max',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-opus-5-6',
        effort: 'max',
      },
      {
        id: 'sonnet-high',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-sonnet-5-6',
        effort: 'high',
      },
      {
        id: 'astra-high',
        provider: 'openai',
        family: 'gpt',
        model: 'gpt-6.3-astra',
        effort: 'high',
      },
      {
        id: 'astra-xhigh',
        provider: 'openai',
        family: 'gpt',
        model: 'gpt-6.3-astra',
        effort: 'xhigh',
      },
      {
        id: 'neon-xhigh',
        provider: 'google',
        family: 'gemini',
        model: 'gemini-4-neon',
        effort: 'xhigh',
      },
    ],
    clientRoles: [
      { role: 'architect', client: 'claude-code', profiles: ['fable-high'] },
      { role: 'implementer', client: 'claude-code', profiles: ['opus-high'] },
      { role: 'implementer', client: 'codex', profiles: ['astra-high'] },
    ],
    review: {
      required: [
        { role: 'review-of-claude', paths: 'repository' },
        { role: 'review-of-sol', paths: 'repository' },
      ],
      familyPolicy: [
        { role: 'review-of-claude', policy: 'other-family' },
        { role: 'review-of-sol', policy: 'other-family' },
        { role: 'qa-engineer', policy: 'any' },
      ],
    },
    qa: { required: [{ role: 'qa-engineer', paths: 'repository' }] },
    security: {
      providerData: [
        {
          provider: 'openai',
          operations: ['review'],
          sides: ['base', 'candidate'],
          attachments: false,
        },
        {
          provider: 'anthropic',
          operations: ['qa', 'review'],
          sides: ['base', 'candidate'],
          attachments: false,
        },
        {
          provider: 'google',
          operations: ['review'],
          sides: ['base', 'candidate'],
          attachments: false,
        },
      ],
    },
  };

  const project = makeProject(t, full);
  const data = await rolesModel({ repository: project.folder, git: gitPath() }, project.host);
  const html = renderPage({ ...BASE_PAGE, roles: data });
  const embedded = dataOf(html).roles!;
  assert.equal(embedded.workingConfig?.exceedsSetups, true);
  assert.equal(embedded.report.workingFolder.state, 'read');
  assert.deepEqual(
    embedded.report.workingFolder.matrix.matrix.map((row) => row.role),
    ['architect', 'qa-engineer', 'implementer', 'review-of-claude', 'review-of-sol'],
  );

  // Build the exact command the page produces for changing one client cell + one Temrax cell.
  const cmd = helpers.rmBuildSetCommand(
    [
      {
        role: 'implementer',
        starter: 'claude-code',
        remove: false,
        callerModel: false,
        models: [
          { provider: 'anthropic', model: 'claude-sonnet-5-6', effort: 'high' },
          { provider: 'anthropic', model: 'claude-opus-5-6', effort: 'high' },
        ],
      },
      {
        role: 'review-of-claude',
        starter: 'temrax',
        remove: false,
        callerModel: false,
        models: [
          { provider: 'openai', model: 'gpt-6.3-astra', effort: 'xhigh' },
          { provider: 'google', model: 'gemini-4-neon', effort: 'xhigh' },
        ],
      },
    ],
    embedded.report.workingFolder.fingerprint,
    embedded.catalog.models,
    embedded.workingConfig!.existingModels,
  );
  const argv = splitCommand(cmd);
  assert.equal(argv[0], 'temrax');
  const answer = await project.run(...argv.slice(1), '--repository', project.folder);
  assert.equal(answer.exit, EXIT.passed, answer.text);

  const written = readFileSync(join(project.folder, 'temrax.config.json'), 'utf8');
  const matrix = describeRoles(resolveConfig({ project: written }), READY);
  assert.deepEqual(
    matrix.matrix
      .find((row) => row.role === 'implementer')
      ?.set['claude-code']?.profiles.map((p) => `${p.model}:${p.effort}`),
    ['claude-sonnet-5-6:high', 'claude-opus-5-6:high'],
  );
  assert.deepEqual(
    matrix.matrix
      .find((row) => row.role === 'review-of-claude')
      ?.set.temrax?.profiles.map((p) => `${p.model}:${p.effort}`),
    ['gpt-6.3-astra:xhigh', 'gemini-4-neon:xhigh'],
  );
  const diff = execFileSync(
    gitPath(),
    ['-C', project.folder, 'diff', '--unified=0', 'temrax.config.json'],
    {
      encoding: 'utf8',
    },
  );
  assert.doesNotMatch(diff, /architect|qa-engineer|review-of-sol/u);
});

test('marks review ending, provider data release, and unknown cost before copying', async (t) => {
  const project = makeProject(t, example());
  const data = await rolesModel({ repository: project.folder, git: gitPath() }, project.host);
  assert.equal(data.report.workingFolder.state, 'read');
  const workingMatrix = data.report.workingFolder.matrix;

  // Switching review to Google + an unpriced custom model marks data release and cost unknown.
  const setNotices = helpers.rmSetNotices(
    [
      {
        role: 'review',
        starter: 'temrax',
        remove: false,
        callerModel: false,
        models: [{ provider: 'google', model: 'gemini-future-preview', effort: 'high' }],
      },
    ],
    workingMatrix,
    data.catalog.models,
  );
  assert.ok(setNotices.some((n) => n.check && /Google may receive project data/u.test(n.text)));
  assert.ok(
    setNotices.some((n) => !n.check && /Cost unknown for gemini-future-preview/u.test(n.text)),
  );

  // Removing the required review role marks that review turns off.
  const removeNotices = helpers.rmSetNotices(
    [{ role: 'review', starter: 'temrax', remove: true, callerModel: false, models: [] }],
    workingMatrix,
    data.catalog.models,
  );
  assert.ok(removeNotices.some((n) => n.check && /Review turns off for role review/u.test(n.text)));

  // In setup chooser: choosing verify turns review off; narrowing scope marks outside paths.
  const verifyNotices = helpers.rmApplyNotices(
    {
      setup: 'verify',
      writers: ['claude'],
      customReviewers: false,
      reviewers: [],
      customQa: false,
      qa: null,
      scopeKind: 'repository',
      scopePaths: '',
      pay: 'subscription',
    },
    workingMatrix,
    data.workingConfig,
    data.catalog.models,
  );
  assert.ok(verifyNotices.some((n) => n.check && /Review turns off\./u.test(n.text)));

  const qaNotices = helpers.rmApplyNotices(
    {
      setup: 'review-and-qa',
      writers: ['claude'],
      customReviewers: false,
      reviewers: [],
      customQa: false,
      qa: null,
      scopeKind: 'paths',
      scopePaths: 'src/',
      pay: 'subscription',
    },
    workingMatrix,
    data.workingConfig,
    data.catalog.models,
  );
  assert.ok(
    qaNotices.some(
      (n) => n.check && /Review turns off for every change outside src\//u.test(n.text),
    ),
  );
  assert.ok(
    qaNotices.some(
      (n) => n.check && /Anthropic may receive project data: qa, base\./u.test(n.text),
    ),
  );

  const applyCmd = helpers.rmBuildApplyCommand(
    {
      setup: 'review-and-qa',
      writers: ['claude', 'codex'],
      customReviewers: false,
      reviewers: [],
      customQa: false,
      qa: null,
      scopeKind: 'paths',
      scopePaths: 'src/, docs/',
      scopeChanged: true,
      pay: 'subscription',
    },
    data.report.workingFolder.fingerprint,
  );
  assert.equal(
    applyCmd,
    `temrax roles apply --setup review-and-qa --writers claude,codex --scope src/,docs/ --pay subscription --expect ${data.report.workingFolder.fingerprint}`,
  );
});

test('hostile role, model, and branch names stay plain text under CSP and API keys never leak', async (t) => {
  const secretValue = ['toy', 'key', 'never', 'appear', 'in', 'html', '987654321'].join('-');
  const apiConfig = {
    ...example(),
    router: { ...example().router, route: 'api-first', maxBudgetUsd: 10 },
    credentials: { names: [{ provider: 'openai', name: 'TEMRAX_OPENAI_API_KEY' }] },
  };
  const project = makeProject(t, apiConfig);
  const host = {
    ...project.host,
    environment: { ...project.host.environment, TEMRAX_OPENAI_API_KEY: secretValue },
  };
  const realData = await rolesModel({ repository: project.folder, git: gitPath() }, host);

  const hostile = '</script><script>alert(1)</script><img src=x onerror=alert(1)>';
  assert.equal(realData.report.workingFolder.state, 'read');
  const injected: RolesPageData = {
    ...realData,
    report: {
      ...realData.report,
      inEffect: { ...realData.report.inEffect, branch: hostile },
      workingFolder: {
        ...realData.report.workingFolder,
        matrix: {
          ...realData.report.workingFolder.matrix,
          matrix: [
            {
              role: hostile,
              set: {
                'claude-code': {
                  callerModel: false,
                  profiles: [
                    {
                      id: 'x',
                      provider: 'anthropic',
                      family: 'claude',
                      model: hostile,
                      effort: 'high',
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    },
  };

  const html = renderPage({ ...BASE_PAGE, roles: injected });
  assert.equal(html.match(/<script/gu)?.length, 2);
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes(secretValue));
  assert.ok(html.includes('TEMRAX_OPENAI_API_KEY'));
  const parsed = dataOf(html).roles!;
  assert.equal(parsed.report.inEffect.branch, hostile);
  assert.equal(parsed.report.workingFolder.state, 'read');
  assert.equal(parsed.report.workingFolder.matrix.matrix[0]!.role, hostile);
  assert.equal(
    parsed.report.workingFolder.matrix.matrix[0]!.set['claude-code']!.profiles[0]!.model,
    hostile,
  );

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
  assert.doesNotMatch(
    ROLES_JS,
    /innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|document\.write|\beval\b/u,
  );
});
