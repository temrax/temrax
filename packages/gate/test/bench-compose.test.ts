import { fixtureViews } from './support/review-views.ts';
// Bench cases of the gate's composition for the review and gate evidence: a refusal and its
// permitted twin for the review binding, the family rule, the single-family mode, the risk tag and
// the omitted content, each on a real Git repository with real stores, the validity computed from
// the stored pair and the views the router would build. The expected values were written by an
// author who read only the design notes (the gate, the review assignment, the verdict record and
// the governance records) and the scenario in words, never the code or these tests.
//
// The world holds no green verify record: running one starts helper processes, which the open
// path (`compose-green.test.ts`) does in CI. So every decision here is a block that also names
// `verify_missing`. The review judgement shows in the other reasons: a scenario the notes call open
// has no reason but that one, and counts its records. The common world: version-5 configuration,
// required role `review` on every path, a second review for the tag `security`, an authorized
// contract head without surfaces, and a pull request that changes `app/one.ts`, `app/two.ts` and
// `docs/note.md` (the files exist in the base, so the delivery modifies them).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, test, type TestContext } from 'node:test';
import type { StackAdapter } from '@temrax/core/evidence';
import {
  canonicalGovernanceText,
  parseGovernanceRecord,
  type Verdict,
} from '@temrax/schema/governance';
import { gitGovernanceStore, localEvidenceStore } from '@temrax/verify';
import { judgeGate } from '../src/index.ts';
import type { GateInput } from '../src/index.ts';
import { authorizeContract, copyRepository, gateRepository } from './support/repository.ts';
import type { GateRepository } from './support/repository.ts';
import { contractHead, digestOf, verdict } from './support/world.ts';
import type { ConfigOptions, VerdictOptions } from './support/world.ts';

const unused = () => Promise.reject(new Error('no recheck runs without a green record'));
const adapter: StackAdapter = {
  describe: unused,
  steps: unused,
  inventory: unused,
  evidence: unused,
  layout: unused,
  affected: unused,
};

const rootFiles = {
  'app/one.ts': 'one 0\n',
  'app/two.ts': 'two 0\n',
  'docs/note.md': 'note 0\n',
  'tools/other.txt': 'other 0\n',
  'lib/untouched.ts': 'lib 0\n',
};
const delivery = {
  'app/one.ts': 'one 1\n',
  'app/two.ts': 'two 1\n',
  'docs/note.md': 'note 1\n',
};
const view = {
  sha256: digestOf('bench view'),
  paths: ['app/one.ts', 'app/two.ts', 'docs/note.md'],
};

const commonConfig: ConfigOptions = {
  assignments: { review: ['sol', 'fable'], 'second-review': ['sol', 'astra'] },
  policies: { review: 'other-family', 'second-review': 'other-model' },
  required: [{ role: 'review', paths: 'repository' }],
  second: { role: 'second-review', tags: ['security'] },
  gateEffect: 'required',
};

interface Placed {
  readonly base: string;
  readonly head: string;
  readonly merge: string;
}
interface Bound {
  readonly base: string;
  readonly head: string;
}
interface Context {
  readonly repository: GateRepository;
  /** The base the common world's pull request starts from. */
  readonly root: string;
  readonly delivery: Placed;
}
interface Setup {
  readonly subject: Placed;
  readonly records: Readonly<Record<string, Verdict>>;
  readonly viewOf?: GateInput['viewOf'];
}
interface Expected {
  /** The oracle's decision: `merge` means no reason beyond the absent verify result. */
  readonly decision: 'merge' | 'block';
  readonly reasons: readonly (readonly [string, string, string | null])[];
  readonly disclosures: readonly string[];
  readonly counted: readonly string[];
}
interface Scenario {
  readonly name: string;
  readonly config?: ConfigOptions;
  readonly risks?: readonly string[];
  readonly setup: (context: Context) => Setup;
  readonly expected: Expected;
}

/** The pull request on `base`: the head that changes the three files, and their merge. */
function place(repository: GateRepository, base: string): Placed {
  const head = repository.commitOn(base, delivery, 'Delivery');
  return { base, head, merge: repository.mergeOf(base, head) };
}

/** A verdict bound to `bound` and to the world's view (or `reviewedView`). */
function reviewed(
  bound: Bound,
  options: VerdictOptions = {},
  reviewedView: { sha256: string; paths: readonly string[] } = view,
): Verdict {
  const record = verdict({ ...bound, ...options });
  const next = { ...record, binding: { ...record.binding, view: reviewedView } };
  return parseGovernanceRecord(canonicalGovernanceText(next), 'verdict');
}

/** The pull request as it stands: records bound to its own base and head. */
const ordinary =
  (records: (bound: Bound) => Readonly<Record<string, Verdict>>) =>
  (context: Context): Setup => {
    const subject = context.delivery;
    return { subject, records: records({ base: subject.base, head: subject.head }) };
  };

const none: Expected['reasons'] = [];
const stale = (record: string) => [['record_stale', 'review', record]] as const;
const only = (code: string, role: string, record: string | null) => [[code, role, record]] as const;

const scenarios: readonly Scenario[] = [
  {
    name: 'bind-unchanged: a verdict of the pair as it stands counts',
    setup: ordinary((bound) => ({ V1: reviewed(bound) })),
    expected: { decision: 'merge', reasons: none, disclosures: [], counted: ['V1'] },
  },
  {
    name: 'bind-head-moved: the candidate changed after the verdict',
    setup: (context) => {
      const subject = context.delivery;
      const earlier = context.repository.commitOn(
        context.root,
        { ...delivery, 'app/one.ts': 'one other\n' },
        'Earlier head',
      );
      return { subject, records: { V1: reviewed({ base: subject.base, head: earlier }) } };
    },
    expected: { decision: 'block', reasons: stale('V1'), disclosures: [], counted: [] },
  },
  {
    name: 'bind-head-moved-no-file-change: a new head with the same files counts',
    setup: (context) => {
      const subject = context.delivery;
      const earlier = context.repository.commitOn(context.root, delivery, 'Earlier head');
      return { subject, records: { V1: reviewed({ base: subject.base, head: earlier }) } };
    },
    expected: { decision: 'merge', reasons: none, disclosures: [], counted: ['V1'] },
  },
  {
    name: 'bind-base-moved-inside-view: a base change to a file of the view is stale',
    setup: (context) => {
      const moved = context.repository.commitOn(
        context.root,
        { 'app/two.ts': 'two moved\n' },
        'Base moved',
      );
      const subject = place(context.repository, moved);
      return { subject, records: { V1: reviewed({ base: context.root, head: subject.head }) } };
    },
    expected: { decision: 'block', reasons: stale('V1'), disclosures: [], counted: [] },
  },
  {
    name: 'bind-base-moved-outside-view: a base change outside the view stays effective',
    setup: (context) => {
      const moved = context.repository.commitOn(
        context.root,
        { 'tools/other.txt': 'other 1\n' },
        'Base moved',
      );
      const subject = place(context.repository, moved);
      return {
        subject,
        records: { V1: reviewed({ base: context.root, head: context.delivery.head }) },
      };
    },
    expected: { decision: 'merge', reasons: none, disclosures: [], counted: ['V1'] },
  },
  {
    name: 'bind-view-changed: the view of the pair today has another hash',
    setup: (context) => ({
      ...ordinary((bound) => ({ V1: reviewed(bound) }))(context),
      viewOf: async () => ({ sha256: digestOf('another view'), paths: [...view.paths] }),
    }),
    expected: { decision: 'block', reasons: stale('V1'), disclosures: [], counted: [] },
  },
  {
    name: 'bind-view-unbuildable: a view that cannot be built is an unknown validity',
    setup: (context) => ({
      ...ordinary((bound) => ({ V1: reviewed(bound) }))(context),
      viewOf: async () => {
        throw new Error('the view cannot be built');
      },
    }),
    expected: {
      decision: 'block',
      reasons: only('validity_unknown', 'review', 'V1'),
      disclosures: [],
      counted: [],
    },
  },
  {
    name: 'bind-other-pull-request: a verdict of another pull request is no verdict here',
    setup: ordinary((bound) => ({ V1: reviewed(bound, { pullRequest: 8 }) })),
    expected: {
      decision: 'block',
      reasons: only('assignment_missing', 'review', null),
      disclosures: [],
      counted: [],
    },
  },
  {
    name: 'bind-author-family-reviewer: a reviewer of the author family is ineligible',
    setup: ordinary((bound) => ({ V1: reviewed(bound, { used: 'fable' }) })),
    expected: {
      decision: 'block',
      reasons: only('family_ineligible', 'review', 'V1'),
      disclosures: [],
      counted: [],
    },
  },
  {
    name: 'family-mode-unset: the same family is ineligible; the record claiming the mode changes nothing',
    setup: ordinary((bound) => ({
      V1: reviewed(bound, { used: 'fable', familyMode: 'single-family' }),
    })),
    expected: {
      decision: 'block',
      reasons: only('family_ineligible', 'review', 'V1'),
      disclosures: [],
      counted: [],
    },
  },
  {
    name: 'family-mode-set: the explicit mode counts another model of the author family, disclosed',
    config: { familyMode: 'single-family' },
    setup: ordinary((bound) => ({
      V1: reviewed(bound, { used: 'fable', familyMode: 'single-family' }),
    })),
    expected: {
      decision: 'merge',
      reasons: none,
      disclosures: ['same-family-review'],
      counted: ['V1'],
    },
  },
  {
    name: 'family-same-model-mode-set: the mode never admits the model an author used',
    config: {
      familyMode: 'single-family',
      assignments: { review: ['sol', 'fable', 'opus'], 'second-review': ['sol', 'astra'] },
    },
    setup: ordinary((bound) => ({
      V1: reviewed(bound, { used: 'opus', familyMode: 'single-family' }),
    })),
    expected: {
      decision: 'block',
      reasons: only('family_ineligible', 'review', 'V1'),
      disclosures: [],
      counted: [],
    },
  },
  {
    name: 'family-other-family-mode-set: another family counts under the mode, with no disclosure',
    config: { familyMode: 'single-family' },
    setup: ordinary((bound) => ({ V1: reviewed(bound) })),
    expected: { decision: 'merge', reasons: none, disclosures: [], counted: ['V1'] },
  },
  {
    name: 'family-mixed-authors-mode-set: authors of two families admit no same-family review',
    config: { familyMode: 'single-family' },
    setup: ordinary((bound) => ({
      V1: reviewed(bound, {
        used: 'fable',
        familyMode: 'single-family',
        authors: [
          { kind: 'author', family: 'claude', model: 'claude-opus-5-5' },
          { kind: 'co-author', family: 'gpt', model: 'gpt-6.1-sol' },
        ],
      }),
    })),
    expected: {
      decision: 'block',
      reasons: only('family_ineligible', 'review', 'V1'),
      disclosures: [],
      counted: [],
    },
  },
  {
    name: 'risk-second-missing: a risk tag with no second assignment',
    risks: ['security'],
    setup: ordinary((bound) => ({ V1: reviewed(bound) })),
    expected: {
      decision: 'block',
      reasons: only('assignment_missing', 'second-review', null),
      disclosures: [],
      counted: ['V1'],
    },
  },
  {
    name: 'risk-second-present: the same candidate with the second review',
    risks: ['security'],
    setup: ordinary((bound) => ({
      V1: reviewed(bound),
      V2: reviewed(bound, { role: 'second-review', used: 'astra', job: 'job-2' }),
    })),
    expected: { decision: 'merge', reasons: none, disclosures: [], counted: ['V1', 'V2'] },
  },
  {
    name: 'risk-second-same-model: a second review on the first review model is ineligible',
    risks: ['security'],
    setup: ordinary((bound) => ({
      V1: reviewed(bound),
      V2: reviewed(bound, { role: 'second-review', used: 'sol', job: 'job-2' }),
    })),
    expected: {
      decision: 'block',
      reasons: only('family_ineligible', 'second-review', 'V2'),
      disclosures: [],
      counted: ['V1'],
    },
  },
  {
    name: 'risk-first-missing: a second review without a first review',
    risks: ['security'],
    setup: ordinary((bound) => ({
      V2: reviewed(bound, { role: 'second-review', used: 'astra', job: 'job-2' }),
    })),
    expected: {
      decision: 'block',
      reasons: [
        ['assignment_missing', 'review', null],
        ['first_review_missing', 'second-review', 'V2'],
      ],
      disclosures: [],
      counted: [],
    },
  },
  {
    name: 'risk-other-tag: a tag with no second assignment configured requires none',
    risks: ['privacy'],
    setup: ordinary((bound) => ({ V1: reviewed(bound) })),
    expected: { decision: 'merge', reasons: none, disclosures: [], counted: ['V1'] },
  },
  {
    name: 'risk-no-tag-second-present: a second review without a tag is outside the required set',
    risks: [],
    setup: ordinary((bound) => ({
      V1: reviewed(bound),
      V2: reviewed(bound, { role: 'second-review', used: 'astra', job: 'job-2' }),
    })),
    expected: { decision: 'merge', reasons: none, disclosures: [], counted: ['V1'] },
  },
  {
    name: 'omit-changed-file: a changed file the review did not see keeps the gate closed',
    setup: ordinary((bound) => ({
      V1: reviewed(bound, { omissions: [{ item: 'candidate:app/two.ts', reason: 'redacted' }] }),
    })),
    expected: {
      decision: 'block',
      reasons: only('content_omitted', 'review', 'V1'),
      disclosures: [],
      counted: [],
    },
  },
  {
    name: 'omit-changed-file-base-side: the base side of a changed file as well',
    setup: ordinary((bound) => ({
      V1: reviewed(bound, { omissions: [{ item: 'base:app/one.ts', reason: 'excluded' }] }),
    })),
    expected: {
      decision: 'block',
      reasons: only('content_omitted', 'review', 'V1'),
      disclosures: [],
      counted: [],
    },
  },
  {
    name: 'omit-folder-above: a withheld folder above a changed path',
    setup: ordinary((bound) => ({
      V1: reviewed(bound, { omissions: [{ item: 'candidate:app/', reason: 'excluded' }] }),
    })),
    expected: {
      decision: 'block',
      reasons: only('content_omitted', 'review', 'V1'),
      disclosures: [],
      counted: [],
    },
  },
  {
    name: 'omit-unchanged-file: an omission of a file the change does not touch is no gap',
    setup: ordinary((bound) => ({
      V1: reviewed(bound, {
        omissions: [{ item: 'candidate:lib/untouched.ts', reason: 'unreadable' }],
      }),
    })),
    expected: { decision: 'merge', reasons: none, disclosures: [], counted: ['V1'] },
  },
  {
    name: 'omit-second-review-changed-file: the second review needs every changed path',
    risks: ['security'],
    setup: ordinary((bound) => ({
      V1: reviewed(bound),
      V2: reviewed(bound, {
        role: 'second-review',
        used: 'astra',
        job: 'job-2',
        omissions: [{ item: 'candidate:docs/note.md', reason: 'redacted' }],
      }),
    })),
    expected: {
      decision: 'block',
      reasons: only('content_omitted', 'second-review', 'V2'),
      disclosures: [],
      counted: ['V1'],
    },
  },
];

async function template(t: TestContext, scenario: Scenario) {
  const repository = gateRepository(t, {
    config: { ...commonConfig, ...scenario.config },
    baseFiles: rootFiles,
    delivery,
  });
  const { base, head, merge } = repository;
  const contract = await authorizeContract(
    repository,
    contractHead({ risks: scenario.risks ?? [], surfaces: [] }),
  );
  return { repository, root: base, contract, delivery: { base, head, merge } };
}

// Cases with the same base configuration and contract start at the same delivery.
// Each writes verdicts and decisions only in its own repository.
const templates = new Map<string, ReturnType<typeof template>>();
let lifetime: TestContext;
before((t) => {
  assert.ok('after' in t);
  lifetime = t;
});

async function world(t: TestContext, scenario: Scenario) {
  const key = JSON.stringify([scenario.config, scenario.risks ?? []]);
  if (!templates.has(key)) templates.set(key, template(lifetime, scenario));
  const source = await templates.get(key)!;
  const { root, contract, delivery } = source;
  const repository = copyRepository(t, source.repository);
  const folder = mkdtempSync(join(tmpdir(), 'temrax-gate-bench-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const setup = scenario.setup({ repository, root, delivery });
  const store = gitGovernanceStore(repository.git, 'verdict');
  const labels = new Map<string, string>();
  for (const [label, record] of Object.entries(setup.records)) {
    labels.set((await store.add(record)).digest, label);
  }
  const input: GateInput = {
    git: repository.git,
    subject: { repository: 'temrax/demo', pullRequest: 7, ...setup.subject },
    contract,
    green: null,
    verification: { evidence: localEvidenceStore(folder), journal: folder, adapter },
    viewOf: setup.viewOf ?? fixtureViews(repository.git, view),
  };
  return { repository, input, labels };
}

describe('gate composition', { concurrency: 3 }, () => {
  for (const scenario of scenarios) benchCase(scenario);
});

function benchCase(scenario: Scenario) {
  test(`bench: ${scenario.name}`, async (t) => {
    const { input, labels, repository } = await world(t, scenario);
    const answer = await judgeGate(input);
    assert.equal(answer.status, 'decided', JSON.stringify(answer));
    if (answer.status !== 'decided') return;
    const { decision } = answer;
    const { merge, ...subject } = input.subject;
    assert.deepEqual(decision.subject, {
      ...subject,
      tree: repository.run('rev-parse', merge + '^{tree}').trim(),
    });
    assert.equal(answer.current, true);
    assert.equal(decision.effectLevel, 'required');
    assert.equal(decision.decision, 'block', 'no green record: the gate is closed');
    const label = (digest: string | null) =>
      digest === null ? '-' : (labels.get(digest) ?? digest);
    assert.ok(decision.reasons.every((reason) => reason.surface === null));
    const actual = decision.reasons.map(
      (reason) => `${reason.code}|${reason.role ?? '-'}|${label(reason.record)}`,
    );
    // The review judgement is every reason but the absent verify result, which these worlds share.
    const verifyMissing = actual.filter((entry) => entry === 'verify_missing|-|-');
    assert.equal(verifyMissing.length, 1);
    const review = actual.filter((entry) => entry !== 'verify_missing|-|-').sort();
    assert.deepEqual(
      review,
      scenario.expected.reasons
        .map(([code, role, record]) => `${code}|${role}|${record ?? '-'}`)
        .sort(),
    );
    assert.equal(review.length === 0, scenario.expected.decision === 'merge');
    assert.deepEqual([...decision.disclosures], [...scenario.expected.disclosures]);
    assert.deepEqual(
      decision.inputs.verdicts.map((digest) => labels.get(digest) ?? digest).sort(),
      [...scenario.expected.counted].sort(),
    );
  });
}

test('bench: every record a world wrote passes its reader and is read back by its store', async (t) => {
  const scenario = scenarios.find((entry) => entry.name.startsWith('risk-second-present'))!;
  const { repository, input, labels } = await world(t, scenario);
  const answer = await judgeGate(input);
  assert.equal(answer.status, 'decided');
  if (answer.status !== 'decided') return;
  const read = async (kind: 'verdict' | 'gate-decision') =>
    (await gitGovernanceStore(repository.git, kind).list()).map((entry) => entry.digest);
  assert.deepEqual((await read('verdict')).sort(), [...labels.keys()].sort());
  assert.deepEqual(await read('gate-decision'), [answer.digest]);
  // The stored decision is the one the composition answered, byte for byte.
  const stored = (await gitGovernanceStore(repository.git, 'gate-decision').list())[0]!;
  assert.equal(canonicalGovernanceText(stored.record), canonicalGovernanceText(answer.decision));
});
