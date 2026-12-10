// G's admission of job V's records (stage 1b, row M7.6a): V's artifact of G's own run and attempt,
// bound by its manifest to run, workflow, subject, pin, plan and the full expected set; each
// refusal code beside its twin, the same artifact with that one thing right. Invented values only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { canonicalJson } from '@temrax/verify';
import {
  admitVerifyRun,
  verifyArtifactName,
  type ExpectedPlan,
  type RunArtifact,
  type RunContext,
} from '../src/index.ts';

type Json = Record<string, any>;
const hex = (digit: string, length: number) => digit.repeat(length);
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const bytes = (text: string) => new TextEncoder().encode(text);

const B = hex('a', 40);
const H = hex('b', 40);
const Q = hex('c', 40);
const T = hex('d', 40);
const stepA = hex('1', 64);
const stepB = hex('2', 64);

const context: RunContext = {
  repository: 'toy-owner/toy-repo',
  run: { id: '4711', attempt: 1 },
  workflow: {
    ref: 'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/main',
    sha: B,
  },
  subject: { base: B, head: H, group: Q, tree: T, pullRequest: 7 },
  pin: { tag: 'pin-12', commit: hex('e', 40) },
};
const derived = { scaffold: hex('8', 64), serverApproval: hex('4', 64) };
const plan: ExpectedPlan & { readonly scaffold: string; readonly serverApproval: string } = {
  basePlan: hex('3', 64),
  confirmation: hex('5', 64),
  contract: hex('6', 64),
  profile: hex('7', 64),
  package: 'TOY-1',
  obligations: [stepA, stepB],
  classes: new Map([
    [stepA, 'test'],
    [stepB, 'test'],
  ]),
  ...derived,
  // G rebuilds the scaffold and the server approval from V's inventory: six cases here.
  derive: (inventory) =>
    inventory.total === 6 ? derived : { scaffold: hex('f', 64), serverApproval: hex('e', 64) },
};
const binding = {
  head: Q,
  tree: T,
  base: B,
  package: plan.package,
  contract: plan.contract,
  profile: plan.profile,
  basePlan: plan.basePlan,
};

function dispatch(step: string, overrides: Json = {}): Json {
  return {
    schemaVersion: 1,
    kind: 'dispatch',
    run: hex('9', 32),
    sequence: step === stepA ? 0 : 1,
    step,
    attempt: 1,
    binding,
    approval: plan.serverApproval,
    effective: { inputs: hex('a', 64), environment: hex('b', 64), tool: hex('c', 64) },
    acquisition: null,
    startedAt: '2026-12-10T20:00:00Z',
    ...overrides,
  };
}
function stepRecord(step: string, dispatchDigest: string, overrides: Json = {}): Json {
  return {
    schemaVersion: 1,
    kind: 'step-record',
    run: hex('9', 32),
    step,
    class: 'test',
    attempt: 1,
    outcome: 'passed',
    origin: 'fresh',
    receipt: {
      dispatch: dispatchDigest,
      endedAt: '2026-12-10T20:01:00Z',
      exit: 0,
      report: hex('d', 64),
      cases: { total: 3, passed: 3, failed: 0, skipped: 0 },
      outputs: null,
    },
    original: null,
    ...overrides,
  };
}

interface Built {
  readonly manifest: Json;
  readonly files: Map<string, string>;
}

/** A whole, bound artifact; `change` edits its records before the manifest is made. */
function build(
  change: {
    dispatch?: (step: string) => Json;
    step?: (step: string, digest: string) => Json;
    green?: (green: Json) => Json;
  } = {},
): Built {
  const files = new Map<string, string>();
  const add = (record: Json) => {
    const text = JSON.stringify(record);
    files.set(sha256(text), text);
    return sha256(text);
  };
  const steps = [stepA, stepB].map((step) => {
    const dispatchDigest = add((change.dispatch ?? dispatch)(step));
    const record = add((change.step ?? stepRecord)(step, dispatchDigest));
    return { step, record };
  });
  const greenRecord = {
    schemaVersion: 1,
    kind: 'green-record',
    binding,
    scaffold: plan.scaffold,
    approval: plan.serverApproval,
    run: hex('9', 32),
    mode: 'observing',
    steps,
    finishedAt: '2026-12-10T20:02:00Z',
  };
  const green = add(change.green ? change.green(greenRecord) : greenRecord);
  const manifest = {
    schemaVersion: 1,
    kind: 'ci-verify-run',
    repository: context.repository,
    run: { ...context.run },
    workflow: { ...context.workflow },
    subject: { ...context.subject },
    pin: { ...context.pin },
    plan: {
      basePlan: plan.basePlan,
      serverApproval: plan.serverApproval,
      confirmation: plan.confirmation,
      contract: plan.contract,
      profile: plan.profile,
    },
    obligations: [...plan.obligations],
    inventory: {
      total: 6,
      kinds: [{ testKind: 'unit', cases: 6 }],
      groups: [{ group: 'toy', cases: 6 }],
    },
    green,
    records: [...files.keys()].sort(),
  };
  return { manifest, files };
}

function artifactOf(built: Built, name = verifyArtifactName(1)): RunArtifact {
  return {
    name,
    content: {
      manifest: JSON.stringify(built.manifest),
      files: new Map([...built.files].map(([digest, text]) => [digest, bytes(text)])),
    },
  };
}

const admit = (...artifacts: RunArtifact[]) => admitVerifyRun(context, plan, artifacts);
const code = (...artifacts: RunArtifact[]) => {
  const answer = admit(...artifacts);
  return answer.status === 'refused' ? answer.code : answer.status;
};
/** The whole artifact with its manifest changed. */
const withManifest = (change: (manifest: Json) => void) => {
  const built = build();
  change(built.manifest);
  return artifactOf(built);
};

test('the bound artifact of the run is admitted with its green record and step records', () => {
  const answer = admit(artifactOf(build()));
  assert.equal(answer.status, 'admitted');
  assert.equal(answer.status === 'admitted' && answer.steps.length, 2);
  // V writes its manifest in canonical form, keys sorted: key order is no fact G compares.
  const built = build();
  const canonical = artifactOf(built);
  assert.equal(
    code({
      ...canonical,
      content: {
        ...(canonical.content as Json),
        manifest: canonicalJson(built.manifest),
      } as RunArtifact['content'],
    }),
    'admitted',
  );
  // Artifacts of other names in the same run (the earlier attempt's, G's own) are not read.
  assert.equal(
    code(
      { name: verifyArtifactName(2), content: 'unreadable' },
      { name: 'queue-gate-attempt-1', content: 'unreadable' },
      artifactOf(build()),
    ),
    'admitted',
  );
});

test('artifact_missing and artifact_ambiguous: exactly one artifact of the attempt', () => {
  assert.equal(code(), 'artifact_missing');
  // The earlier attempt's artifact is not this attempt's.
  assert.equal(code(artifactOf(build(), verifyArtifactName(2))), 'artifact_missing');
  assert.equal(code(artifactOf(build()), artifactOf(build())), 'artifact_ambiguous');
  assert.equal(code(artifactOf(build())), 'admitted');
});

test('artifact_unreadable and manifest_unreadable; their twins read', () => {
  assert.equal(code({ name: verifyArtifactName(1), content: 'unreadable' }), 'artifact_unreadable');
  const built = build();
  const broken: RunArtifact = {
    name: verifyArtifactName(1),
    content: {
      manifest: JSON.stringify({ ...built.manifest, extra: true }),
      files: new Map([...built.files].map(([digest, text]) => [digest, bytes(text)])),
    },
  };
  assert.equal(code(broken), 'manifest_unreadable');
  assert.equal(
    code(withManifest((manifest) => (manifest.schemaVersion = 2))),
    'manifest_unreadable',
  );
  assert.equal(code(artifactOf(built)), 'admitted');
});

test('the run, the attempt and the workflow are G’s own', () => {
  assert.equal(
    code(withManifest((manifest) => (manifest.run.id = '4712'))),
    'artifact_foreign_run',
  );
  assert.equal(
    code(withManifest((manifest) => (manifest.repository = 'toy-owner/other-repo'))),
    'artifact_foreign_run',
  );
  // A manifest of attempt 2 inside the artifact named for attempt 1.
  const second = withManifest((manifest) => (manifest.run.attempt = 2));
  assert.equal(code({ ...second, name: verifyArtifactName(1) }), 'artifact_foreign_attempt');
  assert.equal(
    code(
      withManifest(
        (manifest) =>
          (manifest.workflow.ref =
            'toy-owner/toy-repo/.github/workflows/queue-gate-shadow.yml@refs/heads/main'),
      ),
    ),
    'artifact_foreign_workflow',
  );
  assert.equal(
    code(withManifest((manifest) => (manifest.workflow.sha = H))),
    'artifact_foreign_workflow',
  );
  assert.equal(code(withManifest(() => undefined)), 'admitted');
});

test('the subject, the pin and the plan are the run’s', () => {
  for (const field of ['base', 'head', 'group', 'tree'] as const)
    assert.equal(
      code(withManifest((manifest) => (manifest.subject[field] = hex('f', 40)))),
      'artifact_subject_mismatch',
      field,
    );
  assert.equal(
    code(withManifest((manifest) => (manifest.subject.pullRequest = 8))),
    'artifact_subject_mismatch',
  );
  assert.equal(
    code(withManifest((manifest) => (manifest.pin.tag = 'pin-11'))),
    'artifact_pin_mismatch',
  );
  assert.equal(
    code(withManifest((manifest) => (manifest.pin.commit = hex('f', 40)))),
    'artifact_pin_mismatch',
  );
  for (const field of [
    'basePlan',
    'serverApproval',
    'confirmation',
    'contract',
    'profile',
  ] as const)
    assert.equal(
      code(withManifest((manifest) => (manifest.plan[field] = hex('f', 64)))),
      'artifact_plan_mismatch',
      field,
    );
  assert.equal(code(withManifest(() => undefined)), 'admitted');
});

test('obligations_incomplete: the manifest and the green record name the whole expected set', () => {
  assert.equal(
    code(withManifest((manifest) => (manifest.obligations = [stepA]))),
    'obligations_incomplete',
  );
  // The green record covers only one step of the two.
  const short = build({ green: (green) => ({ ...green, steps: green.steps.slice(0, 1) }) });
  assert.equal(code(artifactOf(short)), 'obligations_incomplete');
  assert.equal(code(artifactOf(build())), 'admitted');
});

test('evidence_unbound: every file is a named record under its own digest', () => {
  const extra = build();
  extra.files.set(sha256('{"stray":true}'), '{"stray":true}');
  assert.equal(code(artifactOf(extra)), 'evidence_unbound');
  const missing = build();
  missing.files.delete(missing.manifest.records[0]);
  assert.equal(code(artifactOf(missing)), 'evidence_unbound');
  const renamed = build();
  const [first] = renamed.manifest.records;
  renamed.files.set(first, renamed.files.get(first)! + ' ');
  assert.equal(code(artifactOf(renamed)), 'evidence_unbound');
  assert.equal(code(artifactOf(build())), 'admitted');
});

test('receipt_unbound: each step record is fresh and passed, its receipt names its own dispatch', () => {
  // A receipt that names a dispatch the artifact does not carry.
  const noDispatch = build({ step: (step) => stepRecord(step, hex('f', 64)) });
  assert.equal(code(artifactOf(noDispatch)), 'receipt_unbound');
  // A dispatch of another step, of another binding, under another approval.
  assert.equal(
    code(artifactOf(build({ dispatch: (step) => dispatch(step === stepA ? stepB : stepA) }))),
    'receipt_unbound',
  );
  assert.equal(
    code(
      artifactOf(
        build({ dispatch: (step) => dispatch(step, { binding: { ...binding, head: H } }) }),
      ),
    ),
    'receipt_unbound',
  );
  assert.equal(
    code(artifactOf(build({ dispatch: (step) => dispatch(step, { approval: hex('f', 64) }) }))),
    'receipt_unbound',
  );
  // A step record or a dispatch of another verify run than the green record's.
  assert.equal(
    code(
      artifactOf(
        build({ step: (step, digest) => stepRecord(step, digest, { run: hex('8', 32) }) }),
      ),
    ),
    'receipt_unbound',
  );
  assert.equal(
    code(artifactOf(build({ dispatch: (step) => dispatch(step, { run: hex('8', 32) }) }))),
    'receipt_unbound',
  );
  // A step of another class than P planned: a test relabelled as a build without report or cases.
  assert.equal(
    code(
      artifactOf(
        build({
          step: (step, digest) =>
            step === stepA
              ? stepRecord(step, digest, {
                  class: 'build',
                  receipt: {
                    dispatch: digest,
                    endedAt: '2026-12-10T20:01:00Z',
                    exit: 0,
                    report: null,
                    cases: null,
                    outputs: null,
                  },
                })
              : stepRecord(step, digest),
        }),
      ),
    ),
    'receipt_unbound',
  );
  // A step record that reuses an earlier result has no receipt of this run.
  const reused = build({
    step: (step) =>
      stepRecord(step, '', {
        origin: 'reused',
        receipt: null,
        original: { record: hex('e', 64), run: hex('9', 32), head: Q, tree: T, base: B },
      }),
  });
  assert.equal(code(artifactOf(reused)), 'receipt_unbound');
  assert.equal(code(artifactOf(build())), 'admitted');
});

test('green_unbound: the green record names Q, T, B, the plan and the server approval', () => {
  for (const [label, change] of [
    [
      'the pull request head instead of Q',
      (green: Json) => ({ ...green, binding: { ...binding, head: H } }),
    ],
    ['another tree', (green: Json) => ({ ...green, binding: { ...binding, tree: hex('f', 40) } })],
    ['another scaffold', (green: Json) => ({ ...green, scaffold: hex('f', 64) })],
    ['another package', (green: Json) => ({ ...green, binding: { ...binding, package: 'TOY-2' } })],
    ['another approval', (green: Json) => ({ ...green, approval: plan.confirmation })],
    ['no green record form', (green: Json) => ({ ...green, kind: 'marker' })],
  ] as [string, (green: Json) => Json][])
    assert.equal(code(artifactOf(build({ green: change }))), 'green_unbound', label);
  assert.equal(code(artifactOf(build())), 'admitted');
});

test('a bound artifact without a green record is failed, not refused', () => {
  const built = build();
  built.manifest.green = null;
  assert.equal(code(artifactOf(built)), 'failed');
});

test("the scaffold and the server approval G derives from V's inventory bind the artifact", () => {
  // V reports another case count: G derives another server approval, which V's manifest does not name.
  const counted = build();
  counted.manifest.inventory = {
    total: 5,
    kinds: [{ testKind: 'unit', cases: 5 }],
    groups: [{ group: 'toy', cases: 5 }],
  };
  assert.equal(code(artifactOf(counted)), 'artifact_plan_mismatch');
  assert.equal(code(artifactOf(build())), 'admitted');
});
