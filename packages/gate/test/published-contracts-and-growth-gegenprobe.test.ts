import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { governanceRecordDigest, parseRecordTips } from '@temrax/schema/governance';
import type { RecordTips, RoleResult, Verdict } from '@temrax/schema/governance';
import { canonicalText, gitGovernanceStore, storeContract } from '@temrax/verify';
import {
  checkGrowth,
  checkPublishedRecords,
  recordTipsOf,
  writeContractChoice,
} from '../src/index.ts';
import type { GrowthFinding, PublishedTip } from '../src/index.ts';
import { gateRepository, plantRecords, type GateRepository } from './support/repository.ts';
import { configOf, contractHead, digestOf, subject } from './support/world.ts';
import {
  approvers,
  checkState,
  commitByHand,
  configWith,
  contractDigestOf,
  contractOf,
  gitIn,
  governanceRecordOf,
  hand,
  headA,
  headB,
  messages,
  refs,
  store,
  tipOf,
  treeOf,
  written,
} from './support/published-gegenprobe.ts';
import type { State } from './support/published-gegenprobe.ts';

const matrix: readonly State[] = [
  {
    name: 'fault: a verdict of another repository',
    stores: { [refs.verdicts]: store(...written('v1'), hand(['v1', 'vF'])) },
  },
  {
    name: 'fault: a role result of another repository',
    stores: { [refs.results]: store(hand(['r1', 'rF'])) },
  },
  {
    name: 'fault: a choice of another repository',
    stores: { [refs.contracts]: store(...written('k1')), [refs.choices]: store(hand(['cF'])) },
  },
  {
    name: 'fault: a choice with an extra field',
    stores: { [refs.contracts]: store(...written('k1')), [refs.choices]: store(hand(['cX'])) },
  },
  {
    name: 'twin: a choice by hand of this repository',
    stores: { [refs.contracts]: store(...written('k1')), [refs.choices]: store(hand(['cA1'])) },
  },
  {
    name: 'fault: two choices for one head',
    stores: {
      [refs.contracts]: store(...written('k1', 'k2')),
      [refs.choices]: store(...written('cA1'), hand(['cA1', 'cA2'])),
    },
  },
  {
    name: 'twin: choices for two heads, one naming a superseded revision',
    stores: {
      [refs.contracts]: store(...written('k1', 'k2')),
      [refs.choices]: store(...written('cA1', 'cB2')),
    },
  },
  {
    name: 'a listed approver authorizes a first revision',
    stores: { [refs.contracts]: store(...written('k1a')) },
  },
  {
    name: 'twin: a first revision the architect authorized',
    stores: { [refs.contracts]: store(...written('k1')) },
  },
  {
    name: 'a listed approver authorizes an addendum',
    stores: { [refs.contracts]: store(...written('k1', 'k2a')) },
  },
  {
    name: 'twin: an addendum the architect authorized',
    stores: { [refs.contracts]: store(...written('k1', 'k2')) },
  },
  {
    name: 'an unlisted approver disqualifies the package even for an addendum',
    stores: { [refs.contracts]: store(hand(['k1', 'k2u'])) },
  },
  {
    name: 'a sound neighbour remains usable beside both revisions of a disqualified package',
    stores: { [refs.contracts]: store(hand(['k2u', 'k3', 'k1'])) },
  },
  {
    name: 'a broken link after an unlisted approver refuses the store',
    stores: { [refs.contracts]: store(hand(['k1', 'k2u', 'brokenAfterGuest'])) },
  },
  {
    name: 'an architect narrowing after an unlisted approver refuses the store',
    stores: { [refs.contracts]: store(hand(['k1', 'k2u', 'narrowerAfterGuest'])) },
  },
  {
    name: 'a removed approver disqualifies a previously authorized narrowing at the later base',
    stores: { [refs.contracts]: store(...written('k1', 'k2approved')) },
    laterApprovers: ['Successor'],
  },
  {
    name: 'fault: a revision narrows without an approver',
    stores: { [refs.contracts]: store(...written('k1'), hand(['k1', 'k2n'])) },
  },
  {
    name: 'fault: a revision without its predecessor',
    stores: { [refs.contracts]: store(hand(['k2o'])) },
  },
  {
    name: 'twin: a revision with its predecessor, both by hand',
    stores: { [refs.contracts]: store(hand(['k1']), hand(['k1', 'k2'])) },
  },
  {
    name: 'fault: two first revisions of one package',
    stores: { [refs.contracts]: store(hand(['k1', 'k1b'])) },
  },
  {
    name: 'twin: first revisions of two packages',
    stores: { [refs.contracts]: store(hand(['k1', 'k3'])) },
  },
  {
    name: 'refs outside the list hold content, broken or not: never answered',
    stores: {
      [refs.contracts]: store(...written('k1')),
      [refs.choices]: store(...written('cA1')),
      [refs.verdicts]: store(...written('v1')),
      [refs.results]: store(...written('r1')),
      [refs.acceptances]: store(...written('a1')),
      'refs/temrax/decisions': store(hand(['vF'], { identity: 'other-author', message: 'x\n' })),
      'refs/temrax/reports/review-1': store(hand(['vX'], { strayEntry: true })),
      'refs/temrax/verdicts-old': store(hand(['v2'], { encodingHeader: true })),
      'refs/heads/refs/temrax/verdicts': store(hand(['vF'], { identity: 'other-author' })),
    },
    setup: (repository) =>
      plantRecords(repository, 'refs/temrax/approvals-old', [canonicalText(contractHead())]),
  },
  {
    name: 'refs whose names end like listed refs hold store-form content: every tip is null',
    stores: {
      'refs/heads/refs/temrax/verdicts': store(hand(['v1'])),
      'refs/refs/temrax/results': store(hand(['r1'])),
      'refs/tags/refs/temrax/choices': store(hand(['cA1'])),
      'refs/remotes/refs/temrax/contracts': store(hand(['k1'])),
    },
  },
  {
    name: "the configuration's contract ref is published, the default one is not",
    contractRef: 'refs/temrax/contract-heads',
    stores: {
      'refs/temrax/contract-heads': store(...written('k1', 'k2')),
      [refs.choices]: store(...written('cA2')),
      [refs.contracts]: store(hand(['k2o'], { identity: 'other-author' })),
    },
  },
  {
    name: 'a choice names a contract the store does not hold: not in the check table',
    stores: { [refs.contracts]: store(...written('k1')), [refs.choices]: store(hand(['cU'])) },
  },
];

let fixture: GateRepository;
before((context) => {
  assert.ok('after' in context);
  fixture = gateRepository(context);
});

describe('published records: the projection check against the oracle', () => {
  for (const state of matrix) {
    test(state.name, (context) => checkState(context, state, fixture));
  }
});

describe('published records: configuration', () => {
  test('a configuration older than version 5 refuses', async (context) => {
    const repository = gateRepository(context);
    const answer = await checkPublishedRecords(
      repository.git,
      configOf({ version: 4 }),
      subject.repository,
    );
    assert.equal(answer.status, 'refused');
    assert.equal(answer.status === 'refused' && answer.reason.code, 'configuration_unsupported');
  });

  for (const contractRef of [refs.acceptances, 'refs/temrax/verdicts/heads']) {
    test(`a contract ref colliding with a governance ref refuses: ${contractRef}`, async (context) => {
      const repository = gateRepository(context);
      const answer = await checkPublishedRecords(
        repository.git,
        configWith(contractRef),
        subject.repository,
      );
      assert.equal(answer.status, 'refused');
      assert.equal(answer.status === 'refused' && answer.reason.code, 'ref_collision');
    });
  }
});

describe('published records: the choice writer', () => {
  test('one choice per head; the same choice again changes nothing', async (context) => {
    const repository = gateRepository(context);
    const config = configOf();
    const contracts = { ...repository.git, ref: refs.contracts };
    await storeContract(contracts, contractOf('k1'), approvers);
    await storeContract(contracts, contractOf('k2'), approvers);
    const choice = {
      repository: subject.repository,
      pullRequest: subject.pullRequest,
      head: headA,
      contract: contractDigestOf('k1'),
    };
    const digest = governanceRecordDigest({
      schemaVersion: 1,
      kind: 'contract-choice',
      ...choice,
    });
    const first = await writeContractChoice(repository.git, config, choice);
    assert.equal(first.status, 'written');
    assert.equal(first.status === 'written' && first.digest, digest);
    const tip = tipOf(repository, refs.choices);
    const again = await writeContractChoice(repository.git, config, choice);
    assert.notEqual(again.status, 'refused');
    assert.equal(tipOf(repository, refs.choices), tip, 'the same choice changes nothing');
    const other = await writeContractChoice(repository.git, config, {
      ...choice,
      contract: contractDigestOf('k2'),
    });
    assert.equal(other.status === 'refused' && other.reason.code, 'choice_conflict');
    const unstored = await writeContractChoice(repository.git, config, {
      ...choice,
      head: headB,
      contract: contractDigestOf('unstored'),
    });
    assert.equal(unstored.status === 'refused' && unstored.reason.code, 'contract_unstored');
    assert.equal(tipOf(repository, refs.choices), tip, 'refusals write nothing');
  });
});

// ---------------------------------------------------------------------------------------------
// Record tips and growth

const byRef = (findings: readonly GrowthFinding[]) =>
  [...findings].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));

const recordTips = (entries: readonly (readonly [string, string])[]): RecordTips => ({
  schemaVersion: 1,
  kind: 'record-tips',
  repository: subject.repository,
  tips: entries.map(([ref, commit]) => ({ ref, commit })),
});

describe('published records: record tips and growth', () => {
  test('checkGrowth names each recorded store that did not only grow', async (context) => {
    const repository = gateRepository(context);
    const verdicts = gitGovernanceStore(repository.git, 'verdict');
    await verdicts.add(governanceRecordOf('v1') as Verdict);
    const first = tipOf(repository, refs.verdicts);
    await verdicts.add(governanceRecordOf('v2') as Verdict);
    const second = tipOf(repository, refs.verdicts);
    await gitGovernanceStore(repository.git, 'role-result').add(
      governanceRecordOf('r1') as RoleResult,
    );
    const result = tipOf(repository, refs.results);
    const unrelated = commitByHand(repository, treeOf(repository, ['v3'], false), [], {
      message: messages.verdict,
    });
    const unknown = digestOf('a commit nobody wrote').slice(0, 40);
    const rewound = (recorded: string, current: string): GrowthFinding => ({
      ref: refs.verdicts,
      reason: 'store_rewound',
      recorded,
      current,
    });
    const rows: readonly {
      name: string;
      recorded: readonly (readonly [string, string])[];
      current: readonly PublishedTip[];
      findings: readonly GrowthFinding[];
    }[] = [
      {
        name: 'recorded equals current',
        recorded: [[refs.verdicts, second]],
        current: [{ ref: refs.verdicts, commit: second }],
        findings: [],
      },
      {
        name: 'the store grew',
        recorded: [[refs.verdicts, first]],
        current: [{ ref: refs.verdicts, commit: second }],
        findings: [],
      },
      {
        name: 'the ref moved back to an older commit',
        recorded: [[refs.verdicts, second]],
        current: [{ ref: refs.verdicts, commit: first }],
        findings: [rewound(second, first)],
      },
      {
        name: 'the ref moved to an unrelated chain',
        recorded: [[refs.verdicts, second]],
        current: [{ ref: refs.verdicts, commit: unrelated }],
        findings: [rewound(second, unrelated)],
      },
      {
        name: 'the recorded commit is unknown to the repository',
        recorded: [[refs.verdicts, unknown]],
        current: [{ ref: refs.verdicts, commit: second }],
        findings: [rewound(unknown, second)],
      },
      {
        name: 'the store is now empty',
        recorded: [[refs.verdicts, second]],
        current: [{ ref: refs.verdicts, commit: null }],
        findings: [
          { ref: refs.verdicts, reason: 'store_removed', recorded: second, current: null },
        ],
      },
      {
        name: 'the ref is missing from the current tips',
        recorded: [[refs.verdicts, second]],
        current: [],
        findings: [
          { ref: refs.verdicts, reason: 'store_removed', recorded: second, current: null },
        ],
      },
      {
        name: 'a store not recorded is not judged',
        recorded: [],
        current: [{ ref: refs.verdicts, commit: second }],
        findings: [],
      },
      {
        name: 'several stores: one removed, one rewound, one grown',
        recorded: [
          [refs.results, result],
          [refs.verdicts, second],
        ],
        current: [
          { ref: refs.choices, commit: null },
          { ref: refs.results, commit: null },
          { ref: refs.verdicts, commit: first },
        ],
        findings: [
          { ref: refs.results, reason: 'store_removed', recorded: result, current: null },
          rewound(second, first),
        ],
      },
    ];
    for (const row of rows) {
      await context.test(row.name, async () => {
        const findings = await checkGrowth(repository.git, recordTips(row.recorded), row.current);
        assert.deepEqual(byRef(findings), row.findings);
      });
    }
  });

  test('recordTipsOf keeps the stores with a tip, sorted by ref', () => {
    const one = digestOf('one').slice(0, 40);
    const two = digestOf('two').slice(0, 40);
    const tips = recordTipsOf(subject.repository, [
      { ref: refs.verdicts, commit: two },
      { ref: refs.choices, commit: null },
      { ref: refs.results, commit: one },
      { ref: refs.contracts, commit: null },
    ]);
    assert.deepEqual(tips, {
      schemaVersion: 1,
      kind: 'record-tips',
      repository: subject.repository,
      tips: [
        { ref: refs.results, commit: one },
        { ref: refs.verdicts, commit: two },
      ],
    });
    assert.deepEqual(parseRecordTips(JSON.stringify(tips)), tips);
  });

  test('a rewind passes the projection check and is caught against recorded tips', async (context) => {
    const repository = gateRepository(context);
    const config = configOf();
    const verdicts = gitGovernanceStore(repository.git, 'verdict');
    await verdicts.add(governanceRecordOf('v1') as Verdict);
    const first = tipOf(repository, refs.verdicts);
    await gitGovernanceStore(repository.git, 'role-result').add(
      governanceRecordOf('r1') as RoleResult,
    );
    const checked = async () => {
      const answer = await checkPublishedRecords(repository.git, config, subject.repository);
      assert.equal(answer.status, 'checked', JSON.stringify(answer));
      return answer.status === 'checked' ? answer.tips : [];
    };
    const recorded = recordTipsOf(subject.repository, await checked());
    await verdicts.add(governanceRecordOf('v2') as Verdict);
    const grown = await checked();
    assert.deepEqual(await checkGrowth(repository.git, recorded, grown), []);
    const later = recordTipsOf(subject.repository, grown);
    const second = tipOf(repository, refs.verdicts);
    gitIn(repository, ['update-ref', refs.verdicts, first]);
    gitIn(repository, ['update-ref', '-d', refs.results]);
    const moved = await checked();
    assert.deepEqual(byRef(await checkGrowth(repository.git, later, moved)), [
      {
        ref: refs.results,
        reason: 'store_removed',
        recorded: grown.find((tip) => tip.ref === refs.results)?.commit,
        current: null,
      },
      rewound(second, first),
    ]);
    function rewound(recordedTip: string, current: string): GrowthFinding {
      return { ref: refs.verdicts, reason: 'store_rewound', recorded: recordedTip, current };
    }
  });
});
