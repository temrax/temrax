// The repository's own self-hosting records: the pin record has its form, the configuration passes
// the configuration loader, the starter accepts it for both authors, the observer observes with free
// text off, slots observe with one review slot, verify observes in a slot folder of its own, the
// queue gate observes, and both published stage tables equal the stage records.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type EffectiveConfigV7,
  fromVersion7,
  mergeGovernanceSettings,
  operationSettings,
  resolveConfig,
  reviewSettings,
} from '../../packages/core/src/config.ts';
import { evidenceSettings } from '../../packages/core/src/evidence.ts';
import { executionSettings, verifyExecutionSettings } from '../../packages/core/src/execution.ts';
import { observationSettings } from '../../packages/core/src/observation.ts';
import { predicateById } from '../../packages/observer/src/predicates.ts';
import { assignReview } from '../../packages/review/src/index.ts';
import { candidate, inputOf } from '../../packages/review/test/support/world.ts';
import type { StageRecord } from '../../packages/schema/src/config.ts';
import { parseVerifyRecord } from '../../packages/schema/src/verify.ts';
import { queueGateStage } from '../ci/queue-rules.ts';
import { gateStageOf } from '../checked-gh.ts';
import { checkGateStage } from '../pinned-gate.ts';
import {
  AUTHORS,
  authorFamily,
  choosePath,
  chooseRole,
  LAST_ROUTE_ONLY_PIN,
  NEUTRAL_ROLE,
  parsePin,
  reviewRole,
  slotStage,
} from '../pinned-review.ts';
import { stageOf } from '../queue-gate/v3/would-run.ts';

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8');

/** The queue gate's shadow: it exists only while a new wrapper version is added and not switched. */
const QUEUE_GATE_SHADOW = '.github/workflows/queue-gate-shadow.yml';
/**
 * Paths review.required names before the pull request that adds them lands: a rule pull request
 * names a new protected file first (row M7.5p named the confirmation's schema, which row M7.5a
 * added; row M7.6p named the two manifests of the queue run's verify jobs, which row M7.6a2 added;
 * row M7.6bp named the queue run's history index and its artifact manifest, which row M7.6b added;
 * row M1.A1cp named the router job record's schema, which row M1.A1c2 added; row M1.S1p named the
 * configuration schema of version 6, which row M1.S1a3 added).
 * Row M2.O12p names the version 2 observer event schema before row M2.O12 adds it.
 * Row M1.W0 names the config v7 schema before M1.W1 and the result v2 schema before M1.W2.
 * Row M2.O7p names the version 3 observer event schema before M2.O7 adds it.
 * Row M7.13p names the four team account schema versions before M7.13 adds them.
 * Row M7.6sp names the version 2 verify plan and run manifests before M7.6s adds them.
 * Row M7.20p names the aggregate assignment and the version 2 verify marker before M7.20 adds them.
 * Row M7.18ap names the version 3 review verdict and role result before M7.18a adds them.
 * Row M7.16p names the version 4 observer event, the team ref and the team report before M7.16 adds them.
 * Row M2.O20p names the router job record v3, the observation report v4 and the team ref and team report v2 before M2.O20 adds them.
 * Row M2.O21p reserves observer events v5 and v6 for M2.O21.
 * Row M4.P4kp reserves the stack v2 request and response and the known-failing record for M4.P4k.
 * Each is named and must not exist yet, so the pull request that adds the file also empties this
 * list.
 */
const PENDING_PATHS: readonly string[] = [
  'packages/schema/observer-event-v5.schema.json',
  'packages/schema/observer-event-v6.schema.json',
  'packages/schema/observer-report-v4.schema.json',
  'packages/schema/observer-team-ref-v2.schema.json',
  'packages/schema/observer-team-report-v2.schema.json',
  'packages/schema/router-job-record-v3.schema.json',
  'packages/schema/stack-request-v2.schema.json',
  'packages/schema/stack-response-v2.schema.json',
  'packages/schema/verify-known-failing-v1.schema.json',
];

test('the pin record names a pin tag outside the release tags and a full commit', () => {
  const pin = parsePin(JSON.parse(read('temrax.pin.json')));
  assert.match(pin.tag, /^pin-[1-9]/u);
  assert.ok(!pin.tag.startsWith('v'));
  assert.match(pin.commit, /^[0-9a-f]{40}$/u);
});

test('the repository configuration loads and gives each author a reviewer of the other provider', () => {
  const text = read('temrax.config.json');
  const config = resolveConfig({ project: text });
  assert.equal(config.router.route, 'api-first');
  assert.ok(config.router.maxBudgetUsd > 0);
  const raw: unknown = JSON.parse(text);
  for (const author of ['claude', 'codex'] as const) {
    assert.equal(reviewRole(raw, author), AUTHORS[author].role);
    assert.equal(chooseRole(raw, author, 'review'), NEUTRAL_ROLE);
  }
});

test("the review command assigns the neutral role a reviewer of the other family for each author, as the starter's role", () => {
  const text = read('temrax.config.json');
  const raw: unknown = JSON.parse(text);
  const config = resolveConfig({ project: text });
  const assign = (author: 'claude' | 'codex', model: string, of = config) =>
    assignReview(
      inputOf({
        role: chooseRole(raw, author, 'review'),
        authors: {
          candidate,
          entries: [{ kind: 'author', family: authorFamily(raw, author), model }],
        },
      }),
      of,
    );
  const outcome = (assignment: ReturnType<typeof assignReview>) =>
    assignment.status === 'assigned'
      ? {
          role: assignment.role,
          policy: assignment.policy,
          eligible: assignment.eligible.map((entry) => [entry.profile.id, entry.disclosure]),
        }
      : { blocked: assignment.reason.code };
  // A Claude author: only the OpenAI profile; the Anthropic one has the author's family.
  assert.deepEqual(outcome(assign('claude', 'claude-opus-5-5')), {
    role: 'review',
    policy: 'other-family',
    eligible: [['openai-review', null]],
  });
  // A Codex author: only the Anthropic profile.
  assert.deepEqual(outcome(assign('codex', 'gpt-6.1-sol')), {
    role: 'review',
    policy: 'other-family',
    eligible: [['anthropic-review', null]],
  });
  // Twin: without its family policy the role is blocked by the review command, and the starter
  // refuses it before.
  const document = JSON.parse(text);
  document.review.familyPolicy = document.review.familyPolicy.filter(
    (entry: { role: string }) => entry.role !== NEUTRAL_ROLE,
  );
  const unpoliced = resolveConfig({ project: JSON.stringify(document) });
  assert.deepEqual(outcome(assign('claude', 'claude-opus-5-5', unpoliced)), {
    blocked: 'role_without_policy',
  });
  assert.throws(
    () => chooseRole(document, 'claude', 'review'),
    (error: { code?: string }) => error.code === 'review_role_unconfigured',
  );
});

test("the router's effect level equals the stage of its last stage record", () => {
  const config = resolveConfig({ project: read('temrax.config.json') });
  const router = (config.delivery?.stages ?? [])
    .filter((record) => record.component === 'router')
    .at(-1);
  assert.ok(router !== undefined);
  assert.ok(['observing', 'required'].includes(router.stage));
  assert.equal(config.router.effectLevel, router.stage);
});

test('the observer observes: its stage record, free text off and a predicate it carries', () => {
  const config = resolveConfig({ project: read('temrax.config.json') });
  const observer = (config.delivery?.stages ?? [])
    .filter((record) => record.component === 'observer')
    .at(-1);
  assert.equal(observer?.stage, 'observing');
  const settings = observationSettings(config);
  assert.equal(settings.freeText, false);
  assert.notEqual(predicateById(settings.predicate), null);
  assert.equal(settings.predicate, 'merged-router-approval');
});

test('slots observe: their stage record, one review slot in a state folder of its own, a starter that takes it', () => {
  const text = read('temrax.config.json');
  const config = resolveConfig({ project: text });
  assert.ok(config.schemaVersion >= 6);
  const slots = (config.delivery?.stages ?? [])
    .filter((record) => record.component === 'slots')
    .at(-1);
  assert.equal(slots?.stage, 'observing');
  assert.equal(slots?.evidence, 'docs/delivery/slots-evidence.md');
  assert.equal(slotStage(JSON.parse(text)), 'observing');
  const settings = executionSettings(config);
  assert.equal(settings.slots.load, 1);
  assert.equal(settings.slots.stateDir, 'pinned-review');
  // A waiting review gives way to the review in front for at most two router job limits.
  assert.ok(settings.slots.acquisitionDeadlineMs <= 2 * config.router.timeoutMs);
  assert.ok(settings.slots.acquisitionDeadlineMs >= config.router.timeoutMs);
  assert.deepEqual(settings.resources, []);
});

test('verify observes: its stage record, a slot folder of its own, the checks this repository can pass', () => {
  const text = read('temrax.config.json');
  const config = resolveConfig({ project: text });
  const verify = (config.delivery?.stages ?? [])
    .filter((record) => record.component === 'verify')
    .at(-1);
  assert.equal(verify?.stage, 'observing');
  assert.equal(verify?.evidence, 'docs/delivery/verify-evidence.md');
  const evidence = evidenceSettings(config);
  assert.equal(evidence.verify.effectLevel, verify?.stage);
  assert.equal(evidence.stack.adapter, 'node');
  assert.deepEqual(evidence.stack.checks, ['typecheck', 'format']);
  // Verify never shares the review slot: its folder differs from the starter's, every other slot
  // value is the starter's.
  const reviews = executionSettings(config);
  const own = verifyExecutionSettings(config);
  assert.equal(reviews.slots.stateDir, 'pinned-review');
  assert.equal(own.slots.stateDir, 'verify');
  assert.deepEqual({ ...own.slots, stateDir: reviews.slots.stateDir }, reviews.slots);
  assert.deepEqual(own.resources, reviews.resources);
  // The starter keeps taking the review folder, whatever verify names.
  assert.equal(slotStage(JSON.parse(text)), 'observing');
});

test('review and gate observe from pin-8: their stage records, the starter takes the review path, the launcher runs the gate', () => {
  const text = read('temrax.config.json');
  const raw: unknown = JSON.parse(text);
  const config = resolveConfig({ project: text });
  assert.ok(config.schemaVersion >= 6);
  const pin = parsePin(JSON.parse(read('temrax.pin.json')));
  for (const component of ['review', 'gate']) {
    const record = (config.delivery?.stages ?? [])
      .filter((entry) => entry.component === component)
      .at(-1);
    assert.equal(record?.stage, 'observing');
    assert.equal(record?.evidence, 'docs/delivery/review-gate-evidence.md');
    assert.match(record?.decision ?? '', /pin pin-8, pull request [1-9][0-9]*$/u);
  }
  // The starter's decision from this file and pin: the review path, for both authors.
  assert.equal(choosePath(raw, pin).path, 'review');
  assert.ok(Number(pin.tag.slice('pin-'.length)) > LAST_ROUTE_ONLY_PIN);
  assert.equal(authorFamily(raw, 'claude'), 'claude');
  assert.equal(authorFamily(raw, 'codex'), 'gpt');
  // The launcher's stage check passes, and the checked submit sees the gate in use.
  assert.doesNotThrow(() => checkGateStage(raw));
  assert.equal(gateStageOf(text), 'observing');
  // Nothing binds: the verdict, the gate and verify observe; the router stays where it was.
  const governance = mergeGovernanceSettings(config);
  assert.equal(governance.verdict.effectLevel, 'observing');
  assert.equal(governance.gate.effectLevel, 'observing');
  assert.equal(evidenceSettings(config).verify.effectLevel, 'observing');
  assert.equal(config.router.effectLevel, 'required');
});

test('the queue gate observes from pin-9: its stage record, read alike by admission and the wrapper', () => {
  const text = read('temrax.config.json');
  const record = (resolveConfig({ project: text }).delivery?.stages ?? [])
    .filter((entry) => entry.component === 'queue-gate')
    .at(-1);
  assert.equal(record?.stage, 'observing');
  assert.equal(record?.evidence, 'docs/delivery/self-hosting.md');
  assert.match(record?.decision ?? '', /pin pin-9, pull request [1-9][0-9]*$/u);
  // Admission and main-audit read the record as the wrapper does: nothing binds. The pin is not
  // asserted: the way back to pin-8 keeps this record and changes only the pin record.
  assert.equal(queueGateStage(text), 'observing');
  assert.deepEqual(stageOf(Buffer.from(text, 'utf8')), { stage: 'observing' });
});

test('the review rule, the approver and the contract store stay in place for worker turns', () => {
  const config = resolveConfig({ project: read('temrax.config.json') });
  assert.equal(operationSettings(config).mode, 'single-user');
  const review = reviewSettings(config);
  assert.deepEqual(review.familyPolicy, [
    { role: 'review-of-claude', policy: 'other-family' },
    { role: 'review-of-codex', policy: 'other-family' },
    { role: 'review', policy: 'other-family' },
  ]);
  assert.equal(review.familyMode, 'cross-family');
  // One review and one narrow round over the fixes; blockers and majors are fixed, minors listed.
  assert.equal(review.rounds, 2);
  assert.equal(review.shortCheck, true);
  assert.deepEqual(review.fixLevels, ['blocker', 'major']);
  assert.deepEqual(review.second.tags, []);
  assert.equal(review.acceptNonStrict, false);
  // Only the review roles have family policies. The worker cannot take a review.
  assert.ok(fromVersion7(config));
  assert.deepEqual(
    config.router.assignments.map((assignment) => assignment.role),
    [...review.familyPolicy.map((entry) => entry.role), ...config.work.roles],
  );
  // One approver, a dedicated machine account (owner decision): it authorizes a narrowing contract
  // revision and accepts surfaces; the architect role writes the rest.
  assert.deepEqual(mergeGovernanceSettings(config).approvers, ['temrax-approver']);
  assert.equal(evidenceSettings(config).git.contractRef, 'refs/temrax/contracts');
});

test("review.required covers every shipped package's code and the enforcing tooling, and no test or doc", () => {
  const config = resolveConfig({ project: read('temrax.config.json') });
  const required = reviewSettings(config).required;
  // One role, the neutral one the starter passes for every author (self-hosting.md, M7.R).
  assert.deepEqual(
    required.map((entry) => entry.role),
    [NEUTRAL_ROLE],
  );
  const paths = required[0]!.paths;
  assert.ok(Array.isArray(paths));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const expected: string[] = [];
  for (const name of readdirSync(join(root, 'packages'))) {
    const manifest = JSON.parse(read(`packages/${name}/package.json`)) as { private?: boolean };
    if (manifest.private === true) {
      assert.ok(!paths.some((path) => path.startsWith(`packages/${name}/`)), name);
      continue;
    }
    expected.push(`packages/${name}/package.json`);
    if (existsSync(join(root, 'packages', name, 'src'))) expected.push(`packages/${name}/src/`);
    for (const entry of readdirSync(join(root, 'packages', name)))
      if (entry.endsWith('.schema.json')) expected.push(`packages/${name}/${entry}`);
  }
  for (const path of expected) assert.ok(paths.includes(path), path);
  for (const path of [
    'scripts/pinned-review.ts',
    'scripts/pinned-gate.ts',
    'scripts/checked-gh.ts',
    'scripts/contract-head.ts',
    '.githooks/lib/',
    '.github/workflows/ci.yml',
    // The queue gate's wrapper, its required workflow and its shadow (row M7.4d).
    'scripts/queue-gate/',
    '.github/workflows/queue-gate.yml',
    QUEUE_GATE_SHADOW,
  ])
    assert.ok(paths.includes(path), path);
  // A pending path is named and does not exist yet: once it exists the test fails until the list
  // drops it, so the list cannot outlive the file it waits for.
  for (const path of PENDING_PATHS) {
    assert.ok(paths.includes(path), path);
    assert.ok(!existsSync(join(root, path)), path);
  }
  // Every named path exists but the pending ones and the shadow, which exists only between the pull
  // request that adds a new wrapper version and the one that switches to it; no prefix reaches a
  // test folder or the docs.
  for (const path of paths) {
    if (path !== QUEUE_GATE_SHADOW && !PENDING_PATHS.includes(path))
      assert.ok(existsSync(join(root, path)), path);
    const parts = path.split('/');
    assert.ok(!parts.includes('test') && parts[0] !== 'docs', path);
  }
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
  // The start text carries the rule.
  assert.match(
    read('AGENTS.md'),
    /One delivery package per pull request;\s+its authorized version-2/u,
  );
});

test('the report folder of verify and its runners is ignored, so a second run starts clean', () => {
  const lines = read('.gitignore')
    .split(/\r?\n/u)
    .map((line) => line.trim());
  assert.ok(lines.includes('.temrax/'));
});

function assertStageTable(
  document: string,
  records: readonly Pick<StageRecord, 'component' | 'stage' | 'date'>[],
) {
  const start = '<!-- stage-plan:start -->';
  const from = document.indexOf(start);
  const to = document.indexOf('<!-- stage-plan:end -->');
  assert.ok(from >= 0 && to > from, 'missing stage table markers');
  const [header, , ...rows] = document
    .slice(from + start.length, to)
    .trim()
    .split('\n')
    .map((line) => line.split('|').map((cell) => cell.trim()));
  assert.ok(header && rows.length > 0);
  // The self-hosting table also has columns for the ladder step and pin.
  const component = header.indexOf('Component');
  const stage = header.indexOf('Stage');
  const date = header.indexOf('Since');
  assert.deepEqual(
    rows.map((row) => [row[component]?.replaceAll('`', ''), row[stage], row[date]]),
    records.map((record) => [record.component, record.stage, record.date]),
  );
}

test('the stage table equals the stage records', () => {
  const config = resolveConfig({ project: read('temrax.config.json') });
  assertStageTable(read('docs/delivery/self-hosting.md'), config.delivery?.stages ?? []);
});

test('the README stage table equals the stage records', () => {
  const config = resolveConfig({ project: read('temrax.config.json') });
  assertStageTable(read('README.md'), config.delivery?.stages ?? []);
});

test('a different stage in the README table fails the comparison', () => {
  const records = [{ component: 'example', stage: 'observing', date: '2026-01-01' }] as const;
  const table = [
    '<!-- stage-plan:start -->',
    '| Component | Stage | Since | Evidence |',
    '| --- | --- | --- | --- |',
    '| `example` | observing | 2026-01-01 | [Evidence](example.md) |',
    '<!-- stage-plan:end -->',
  ].join('\n');
  assertStageTable(table, records);
  assert.throws(
    () => assertStageTable(table.replace('observing', 'required'), records),
    assert.AssertionError,
  );
});

function assertWorkerRoles(config: EffectiveConfigV7) {
  const workers = [
    { role: 'work-codex', id: 'openai-work', effort: 'high' },
    { role: 'work-codex-xhigh', id: 'openai-work-xhigh', effort: 'xhigh' },
  ];
  assert.deepEqual(config.work, {
    roles: workers.map((worker) => worker.role),
    timeoutMs: 10_800_000,
    maxConcurrentTurns: 4,
  });
  for (const { role, id, effort } of workers) {
    const assignment = config.router.assignments.find((entry) => entry.role === role);
    assert.deepEqual(assignment?.profiles, [id], role);
    assert.ok(!config.review.familyPolicy.some((entry) => entry.role === role), role);
    assert.deepEqual(
      config.models.find((model) => model.id === id),
      { id, provider: 'openai', family: 'gpt', model: 'gpt-6.3-astra', effort },
    );
  }
}

test('the subscription workers have separate profiles and share the project limits', () => {
  const config = resolveConfig({ project: read('temrax.config.json') });
  assert.ok(fromVersion7(config));
  assertWorkerRoles(config);

  for (const profile of ['openai-work', 'openai-review']) {
    const assignments = config.router.assignments.map((entry) =>
      entry.role === 'work-codex-xhigh' ? { ...entry, profiles: [profile] } : entry,
    );
    const router = { ...config.router, assignments };
    assert.throws(() => assertWorkerRoles({ ...config, router }), assert.AssertionError, profile);
  }
  const models = config.models.map((model) =>
    model.id === 'openai-work' ? { ...model, effort: 'xhigh' } : model,
  );
  assert.throws(() => assertWorkerRoles({ ...config, models }), assert.AssertionError);
});

test('the measurement line stays off', () => {
  const text = read('temrax.config.json');
  const config = resolveConfig({ project: text });
  assert.ok(fromVersion7(config));
  assert.equal(Object.hasOwn(JSON.parse(text).observation, 'measurementLine'), false);
  assert.equal(config.observation.measurementLine, false);
});

test('the data release (REQ-SEC-003) covers each assigned operation and grants work only to openai', () => {
  const config = resolveConfig({ project: read('temrax.config.json') });
  assert.ok(fromVersion7(config));
  const release = config.security.providerData;
  assert.deepEqual(release, [
    {
      provider: 'openai',
      operations: ['review', 'role', 'work'],
      sides: ['base', 'candidate'],
      attachments: false,
    },
    {
      provider: 'anthropic',
      operations: ['review'],
      sides: ['base', 'candidate'],
      attachments: false,
    },
  ]);
  const providers = new Map(config.models.map((model) => [model.id, model.provider]));
  for (const assignment of config.router.assignments) {
    const operation = config.work.roles.includes(assignment.role) ? 'work' : 'review';
    for (const profile of assignment.profiles) {
      const provider = providers.get(profile);
      const grant = release?.find((entry) => entry.provider === provider);
      assert.ok(grant?.operations.includes(operation), `${assignment.role}: ${profile}`);
    }
  }
});
