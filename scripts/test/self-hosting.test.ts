// Exercise the repository's configuration through the tools that make delivery decisions.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fromVersion7, fromVersion9, resolveConfig } from '../../packages/core/src/config.ts';
import { executionSettings, verifyExecutionSettings } from '../../packages/core/src/execution.ts';
import { observationSettings } from '../../packages/core/src/observation.ts';
import { judgeDelivery } from '../../packages/gate/src/index.ts';
import { deliveryOf } from '../../packages/gate/test/support/world.ts';
import { assignReview } from '../../packages/review/src/index.ts';
import { candidate, inputOf } from '../../packages/review/test/support/world.ts';
import { parseVerifyRecord } from '../../packages/schema/src/verify.ts';
import { queueGateStage } from '../ci/queue-rules.ts';
import { checkGateStage } from '../pinned-gate.ts';
import { authorFamily, choosePath, chooseRole, NEUTRAL_ROLE, parsePin } from '../pinned-review.ts';
import { stageOf } from '../queue-gate/v5/would-run.ts';

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8');

const text = read('temrax.config.json');
const config = resolveConfig({ project: text });

test('the pin record names a full commit', () => {
  const pin = parsePin(JSON.parse(read('temrax.pin.json')));
  assert.match(pin.commit, /^[0-9a-f]{40}$/u);
});

const googleReviewers = [
  'google-neon-high',
  'google-carbon-high',
  'google-neon-low',
  'google-neon-medium',
  'google-neon-xhigh',
  'google-carbon-low',
  'google-carbon-medium',
];

test('each Google review profile names the corresponding model and thinking level', () => {
  const profiles = config.models.filter(
    ({ provider, credentialName }) => provider === 'google' && credentialName !== undefined,
  );
  assert.equal(profiles.length, googleReviewers.length);
  for (const id of googleReviewers) {
    const [, variant, effort] = id.split('-');
    const profile = profiles.find((entry) => entry.id === id);
    assert.ok(profile, id);
    assert.equal(profile.family, 'gemini');
    assert.equal(profile.model, 'gemini-4-' + variant);
    assert.equal(profile.effort, effort);
    assert.equal(profile.credentialName, 'TEMRAX_GOOGLE_API_KEY');
  }
  const clientOnlyGoogle = config.models.filter(
    ({ provider, id, credentialName }) =>
      provider === 'google' && !id.startsWith('google-work-') && credentialName === undefined,
  );
  assert.deepEqual(
    clientOnlyGoogle.map(({ id }) => id),
    ['gemini-helium-high', 'gemini-helium-low'],
  );
  for (const profile of clientOnlyGoogle) {
    assert.equal(profile.credentialName, undefined);
    assert.equal(profile.endpoint, undefined);
    for (const assignment of config.router.assignments) {
      assert.ok(!assignment.profiles.includes(profile.id), assignment.role);
    }
  }
});

test('the seven subscription profiles are separate from reviewers and only two roles select them', () => {
  assert.ok(fromVersion7(config));
  const profiles = config.models.filter(({ id }) => id.startsWith('google-work-'));
  assert.equal(profiles.length, 7);
  for (const reviewer of googleReviewers) {
    const [, variant, effort] = reviewer.split('-');
    const id = 'google-work-' + variant + '-' + effort;
    const profile = profiles.find((entry) => entry.id === id);
    assert.ok(profile, id);
    assert.equal(profile.provider, 'google');
    assert.equal(profile.family, 'gemini');
    assert.equal(profile.model, 'gemini-4-' + variant);
    assert.equal(profile.effort, effort);
    assert.equal(profile.credentialName, undefined);
    assert.equal(profile.endpoint, undefined);
  }
  const roles = config.work.roles;
  assert.deepEqual(roles, ['work-codex', 'work-codex-xhigh', 'work-agy', 'work-agy-xhigh']);
  const assignments = config.router.assignments.filter(({ role }) => roles.includes(role));
  assert.deepEqual(assignments, [
    { role: 'work-codex', profiles: ['openai-work'] },
    { role: 'work-codex-xhigh', profiles: ['openai-work-xhigh'] },
    { role: 'work-agy', profiles: ['google-work-neon-high'] },
    { role: 'work-agy-xhigh', profiles: ['google-work-neon-xhigh'] },
  ]);
  for (const assignment of config.router.assignments) {
    if (!roles.includes(assignment.role))
      assert.ok(!assignment.profiles.some((id) => id.startsWith('google-work-')), assignment.role);
  }
});

test('the starter and review command give each author a reviewer from another family', () => {
  const raw: unknown = JSON.parse(text);
  const pin = parsePin(JSON.parse(read('temrax.pin.json')));
  const { path } = choosePath(raw, pin);
  assert.equal(path, 'review');
  assert.ok(fromVersion7(config));
  for (const [author, eligible, route] of [
    ['claude', ['openai-review', ...googleReviewers], ['openai-review']],
    ['codex', [...googleReviewers, 'anthropic-review'], ['google-neon-high', 'google-carbon-high']],
    ['antigravity', ['openai-review', 'anthropic-review'], ['openai-review']],
  ] as const) {
    const role = chooseRole(raw, author, 'route');
    assert.deepEqual(config.router.assignments.find((a) => a.role === role)?.profiles, route);
    assert.equal(config.review.familyPolicy.find((p) => p.role === role)?.policy, 'other-family');
    const family = authorFamily(raw, author);
    const model = config.models.find((profile) => profile.family === family);
    assert.ok(model);
    const result = assignReview(
      inputOf({
        role: chooseRole(raw, author, path),
        authors: { candidate, entries: [{ kind: 'author', family, model: model.model }] },
      }),
      config,
    );
    assert.equal(result.status, 'assigned');
    assert.deepEqual(
      result.eligible.map(({ profile }) => profile.id),
      eligible,
    );
    for (const { profile } of result.eligible) assert.notEqual(profile.family, family);
  }
});

test('joint authors leave only independent profiles and can exhaust the list', () => {
  const entries = ['claude', 'gpt', 'gemini'].map((family) => {
    const profile = config.models.find((model) => model.family === family);
    assert.ok(profile);
    return { kind: 'author' as const, family, model: profile.model };
  });
  const assign = (count: number) =>
    assignReview(
      inputOf({ role: NEUTRAL_ROLE, authors: { candidate, entries: entries.slice(0, count) } }),
      config,
    );
  const pair = assign(2);
  assert.equal(pair.status, 'assigned');
  assert.deepEqual(
    pair.eligible.map(({ profile }) => profile.id),
    googleReviewers,
  );
  const all = assign(3);
  assert.equal(all.status, 'blocked');
  assert.equal(all.reason.code, 'no_eligible_profile');
});

test('the starter refuses a review role without a family policy', () => {
  const document = JSON.parse(text);
  document.review.familyPolicy = document.review.familyPolicy.filter(
    (entry: { role: string }) => entry.role !== NEUTRAL_ROLE,
  );
  assert.throws(
    () => chooseRole(document, 'claude', 'review'),
    (error: { code?: string }) => error.code === 'review_role_unconfigured',
  );
});

test('without a verdict the gate blocks protective changes and admits verified routine changes', () => {
  const withoutReview = (path: string) =>
    judgeDelivery(deliveryOf({ changed: [path], verdicts: [] }), config);
  for (const path of [
    'packages/cli/src/cli.ts',
    'packages/cli/src/commands/formats/junit-xml.ts',
    'packages/cli/src/deliver.ts',
    'packages/cli/src/qa-engineer.ts',
    'packages/cli/src/qa-order.ts',
    'packages/cli/src/qa.ts',
    'packages/gate/src/qa.ts',
    'packages/cli/src/main.ts',
    'packages/cli/src/outcome.ts',
    'packages/cli/src/verify-marker.ts',
    'packages/cli/src/verify-ci-shard.ts',
    'packages/cli/src/records-fetch.ts',
    'packages/cli/src/gate-merge.ts',
    'packages/cli/src/route-output.ts',
    'packages/cli/src/route-release.ts',
    'packages/core/src/governance-store.ts',
    'packages/core/src/evidence.ts',
    'packages/gate/src/judgement.ts',
    'packages/gate/src/verify-run.ts',
    'packages/keeper-win32-x64/keeper.py',
    'packages/review/src/verdict.ts',
    'packages/review/src/outcome.ts',
    'packages/review/src/round.ts',
    'packages/router/src/verdict.ts',
    'packages/router/src/result.ts',
    'packages/router/src/release.ts',
    'packages/router/src/view/read-profile.ts',
    'packages/schema/src/config.ts',
    'packages/slots/src/admission.ts',
    'packages/supervisor/src/execution.ts',
    'packages/vcs-github/src/github.ts',
    'packages/verify/src/admission.ts',
    'packages/verify/src/digest-store.ts',
    'packages/verify/src/execution-record.ts',
    'packages/verify/src/evidence-store.ts',
    'packages/verify/src/governance-store.ts',
    'packages/verify/src/marker-store.ts',
    'packages/verify/src/canonical.ts',
    'packages/verify/src/case-comparison.ts',
    'packages/verify/src/read-only-tree.ts',
    'scripts/contract-head.ts',
    'scripts/ci/gate.ts',
    'scripts/queue-gate/v5/main.ts',
    '.githooks/lib/checks.ts',
    '.gitleaks.toml',
    '.gitleaksignore',
    '.github/workflows/queue-gate.yml',
    '.github/workflows/another-check.yml',
    'scripts/pinned-review.ts',
    ...[
      'cli',
      'core',
      'gate',
      'review',
      'router',
      'schema',
      'slots',
      'supervisor',
      'vcs-github',
      'verify',
    ].map((name) => `packages/${name}/package.json`),
    ...['core', 'gate', 'review', 'router', 'slots', 'vcs-github', 'verify'].map(
      (name) => `packages/${name}/src/index.ts`,
    ),
    'packages/supervisor/src/public-execution.ts',
  ]) {
    const judgement = withoutReview(path);
    assert.equal(judgement.open, false, path);
    assert.deepEqual(
      judgement.reasons.map(({ code, role }) => [code, role]),
      [['assignment_missing', NEUTRAL_ROLE]],
      path,
    );
  }
  for (const path of [
    'packages/cli/src/doctor.ts',
    'packages/cli/src/observe.ts',
    'packages/cli/src/presets/java.ts',
    'packages/observer/src/index.ts',
    'packages/gate/src/report.ts',
    'packages/router/src/billing.ts',
    'packages/verify/src/graph-cache.ts',
    'temrax.pin.json',
    'docs/delivery/self-hosting.md',
    'packages/schema/config-v7.schema.json',
    'packages/gate/test/judgement.test.ts',
  ]) {
    assert.equal(withoutReview(path).open, true, path);
  }
});

test('admission and the queue wrapper both enforce the required gate', () => {
  assert.doesNotThrow(() => checkGateStage(JSON.parse(text)));
  assert.equal(queueGateStage(text), 'required');
  assert.deepEqual(stageOf(Buffer.from(text, 'utf8')), { stage: 'required' });
});

test('a verification job cannot occupy the review slot', () => {
  assert.notEqual(
    verifyExecutionSettings(config).slots.stateDir,
    executionSettings(config).slots.stateDir,
  );
});

test('the contract head template is a version-2 head the reader takes, with no surfaces', () => {
  const document = read('docs/delivery/contract-heads.md');
  const start = document.indexOf('```json\n');
  const end = document.indexOf('\n```', start + 1);
  assert.ok(start >= 0 && end > start);
  const head = parseVerifyRecord(document.slice(start + '```json\n'.length, end), 'contract-head');
  assert.equal(head.schemaVersion, 2);
  assert.ok(head.schemaVersion === 2 && head.surfaces.length === 0);
  assert.ok(head.schemaVersion === 2 && head.revision === 1 && head.previous === null);
  assert.ok(head.schemaVersion === 2 && head.authorizer.role === 'architect');
});

test('the report folder of verify and its runners is ignored, so a second run starts clean', () => {
  const lines = read('.gitignore')
    .split(/\r?\n/u)
    .map((line) => line.trim());
  assert.ok(lines.includes('.temrax/'));
});

test('the observer cannot collect free text', () => {
  assert.equal(observationSettings(config).freeText, false);
});

test('assignments stay within the approved data release and workers cannot take reviews', () => {
  assert.ok(fromVersion7(config));
  const release = config.security.providerData;
  // A wider grant could send project data to an unapproved provider or operation.
  assert.deepEqual(release, [
    {
      provider: 'openai',
      operations: ['review', 'role', 'work'],
      sides: ['base', 'candidate'],
      attachments: false,
    },
    {
      provider: 'anthropic',
      operations: ['review', 'qa'],
      sides: ['base', 'candidate'],
      attachments: false,
    },
    {
      provider: 'google',
      operations: ['review', 'work'],
      sides: ['base', 'candidate'],
      attachments: false,
    },
  ]);
  const providers = new Map(config.models.map((model) => [model.id, model.provider]));
  for (const assignment of config.router.assignments) {
    const work = config.work.roles.includes(assignment.role);
    if (work) assert.ok(!config.review.familyPolicy.some(({ role }) => role === assignment.role));
    for (const profile of assignment.profiles) {
      const provider = providers.get(profile);
      const grant = release?.find((entry) => entry.provider === provider);
      assert.ok(
        grant?.operations.includes(
          work ? 'work' : assignment.role === 'qa-engineer' ? 'qa' : 'review',
        ),
        `${assignment.role}: ${profile}`,
      );
    }
  }
});

test('no path requires a QA plan and the QA role keeps its profile and model', () => {
  assert.ok(fromVersion9(config));
  const role = 'qa-engineer';
  const review = config.review.required.find((entry) => entry.role === NEUTRAL_ROLE);
  assert.ok(review);
  assert.deepEqual(config.qa?.required, []);
  assert.equal(config.review.familyPolicy.find((entry) => entry.role === role)?.policy, 'any');
  assert.deepEqual(config.router.assignments.find((entry) => entry.role === role)?.profiles, [
    'anthropic-qa',
  ]);
  const profile = config.models.find((entry) => entry.id === 'anthropic-qa');
  assert.deepEqual(
    [profile?.provider, profile?.model, profile?.effort],
    ['anthropic', 'claude-fable-5-2', 'high'],
  );
  assert.equal(config.router.route, 'api-first');
  assert.equal(config.router.maxBudgetUsd, 10);
  assert.equal(config.router.budgetPolicy, 'warn');
});
