// Counter-test for the contract chain of contract head version 2. Every expected outcome below
// comes only from docs/design/config-v5-contract-head-v2.md ("Contract head version 2" and
// "Binding"); the implementation was not read. Heads are built by hand, read back through the
// version-2 head reader first, and their digests come from a canonicalizer of this file.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { parseVerifyRecord, VerifyRecordRefusal } from '@temrax/schema/verify';
import { checkContract, isAddendum, resolveChain } from '@temrax/verify';

type Criterion = { id: string; tests: string[] };
type Surface = {
  id: string;
  mode: 'regression' | 'owner';
  paths: string[];
  baseline: string[];
  criterion: string | null;
};
type Content = {
  package: string;
  scope: string[];
  risks: string[];
  criteria: Criterion[];
  protective: boolean;
  surfaces: Surface[];
};
type Authorizer =
  { role: 'architect'; profile: string | null } | { role: 'approver'; account: string };
type Head = Content & {
  schemaVersion: 2;
  kind: 'contract-head';
  revision: number;
  previous: string | null;
  authorizer: Authorizer;
};
type Revision = { head: Head; digest: string };
type Reason = 'chain_broken' | 'approver_unlisted' | 'narrowing_unapproved';
type Resolution =
  | { outcome: 'authorized'; latest: Revision; revisions: Revision[] }
  | { outcome: 'none' }
  | { outcome: 'unauthorized'; revision: number; reason: Reason };
type Expected =
  | { outcome: 'authorized'; revision: number }
  | { outcome: 'none' }
  | { outcome: 'unauthorized'; reasons: readonly Reason[]; revision?: number };

// The note: the digest is the SHA-256 of the canonical record, keys sorted, no white space.
function canonicalText(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalText).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonicalText(record[key]));
    return '{' + members.join(',') + '}';
  }
  return JSON.stringify(value);
}
const digestOf = (record: unknown): string =>
  createHash('sha256').update(canonicalText(record)).digest('hex');

const architect: Authorizer = { role: 'architect', profile: 'toy-profile' };
const anonymousArchitect: Authorizer = { role: 'architect', profile: null };
const listedApprover: Authorizer = { role: 'approver', account: 'toy-owner' };
const listedInOtherCase: Authorizer = { role: 'approver', account: 'TOY-SECOND' };
const unlistedApprover: Authorizer = { role: 'approver', account: 'toy-stranger' };
// The base's mergeGovernance.approvers; compared without case.
const approvers = ['Toy-Owner', 'toy-second'];

const base: Content = {
  package: 'M9.1',
  scope: ['docs/toy.md', 'packages/toy/'],
  risks: ['toy-auth', 'toy-risk'],
  criteria: [
    {
      id: 'toy-criterion',
      tests: ['packages/toy/test/alpha.test.ts', 'packages/toy/test/beta.test.ts'],
    },
    { id: 'toy-spare', tests: ['packages/toy/test/spare.test.ts'] },
    { id: 'toy-visual', tests: ['packages/toy/test/visual.test.ts'] },
  ],
  protective: true,
  surfaces: [
    {
      id: 'toy-screen',
      mode: 'regression',
      paths: ['packages/toy/ui/', 'packages/toy/views/'],
      baseline: ['packages/toy/test/baseline/screen/', 'packages/toy/test/baseline/wide/'],
      criterion: 'toy-visual',
    },
    {
      id: 'toy-theme',
      mode: 'owner',
      paths: ['packages/toy/theme/dark/'],
      baseline: ['packages/toy/test/theme-baseline/dark/'],
      criterion: null,
    },
  ],
};

function changed(edit: (content: Content) => void, from: Content = base): Content {
  const content = structuredClone(from);
  edit(content);
  return content;
}
function surfaceOf(content: Content, id: string): Surface {
  const found = content.surfaces.find((entry) => entry.id === id);
  assert.ok(found, id);
  return found;
}
function criterionOf(content: Content, id: string): Criterion {
  const found = content.criteria.find((entry) => entry.id === id);
  assert.ok(found, id);
  return found;
}

const otherPackage = changed((content) => {
  content.package = 'M9.2';
});
const unprotected = changed((content) => {
  content.protective = false;
});

function assembled(
  content: Content,
  revision: number,
  previous: string | null,
  authorizer: Authorizer,
): Head {
  return {
    schemaVersion: 2,
    kind: 'contract-head',
    ...structuredClone(content),
    revision,
    previous,
    authorizer,
  };
}

// Every fixture head passes the version-2 reader unchanged before a case uses it.
function headOf(
  content: Content,
  revision: number,
  previous: string | null,
  authorizer: Authorizer,
): Head {
  const head = assembled(content, revision, previous, authorizer);
  const read = parseVerifyRecord(canonicalText(head), 'contract-head');
  assert.deepEqual(read, head, 'a fixture head reads back unchanged');
  return head;
}
function stored(head: Head): Revision {
  return { head, digest: digestOf(head) };
}
function chainOf(steps: readonly (readonly [Content, Authorizer])[]): Revision[] {
  const revisions: Revision[] = [];
  for (const [content, authorizer] of steps) {
    const previous = revisions.at(-1)?.digest ?? null;
    revisions.push(stored(headOf(content, revisions.length + 1, previous, authorizer)));
  }
  return revisions;
}
function revisionAt(revisions: Revision[], packageName: string, revision: number): Revision {
  const found = revisions.filter(
    (entry) => entry.head.package === packageName && entry.head.revision === revision,
  );
  assert.equal(found.length, 1, 'the oracle names exactly one latest revision');
  return found[0]!;
}

function assertResolution(
  revisions: Revision[],
  packageName: string,
  approverList: readonly string[],
  expected: Expected,
): void {
  const resolution = resolveChain(
    revisions,
    packageName,
    approverList as string[],
  ) as unknown as Resolution;
  const summary = JSON.stringify({
    outcome: resolution.outcome,
    reason: resolution.outcome === 'unauthorized' ? resolution.reason : undefined,
    revision: resolution.outcome === 'unauthorized' ? resolution.revision : undefined,
    latest: resolution.outcome === 'authorized' ? resolution.latest.head.revision : undefined,
  });
  assert.equal(resolution.outcome, expected.outcome, summary);
  if (resolution.outcome === 'authorized' && expected.outcome === 'authorized') {
    const latest = revisionAt(revisions, packageName, expected.revision);
    assert.equal(resolution.latest.digest, latest.digest, summary);
    assert.equal(resolution.latest.head.revision, expected.revision, summary);
    const own = revisions.filter((entry) => entry.head.package === packageName);
    assert.deepEqual(
      resolution.revisions.map((entry) => entry.digest).sort(),
      own.map((entry) => entry.digest).sort(),
      summary,
    );
  }
  if (resolution.outcome === 'unauthorized' && expected.outcome === 'unauthorized') {
    assert.ok(expected.reasons.includes(resolution.reason), summary);
    if (expected.revision !== undefined)
      assert.equal(resolution.revision, expected.revision, summary);
  }
}

const authorizedAt = (revision: number): Expected => ({ outcome: 'authorized', revision });
const broken = (revision?: number): Expected => ({
  outcome: 'unauthorized',
  reasons: ['chain_broken'],
  ...(revision === undefined ? {} : { revision }),
});
const unlistedAt = (revision: number): Expected => ({
  outcome: 'unauthorized',
  reasons: ['approver_unlisted'],
  revision,
});
const unapprovedAt = (revision: number): Expected => ({
  outcome: 'unauthorized',
  reasons: ['narrowing_unapproved'],
  revision,
});

// Contents that only add, relative to `from` (default: base). "An addendum that only adds counts
// with either role."
type Step = { name: string; from?: Content; next: Content };
const addenda: Step[] = [
  {
    name: 'a risk tag added',
    next: changed((content) => {
      content.risks = ['toy-auth', 'toy-cache', 'toy-risk'];
    }),
  },
  {
    name: 'a criterion added',
    next: changed((content) => {
      content.criteria.splice(1, 0, {
        id: 'toy-extra',
        tests: ['packages/toy/test/extra.test.ts'],
      });
    }),
  },
  {
    name: 'a criterion test added',
    next: changed((content) => {
      criterionOf(content, 'toy-criterion').tests.push('packages/toy/test/gamma.test.ts');
    }),
  },
  {
    name: 'an owner surface added',
    next: changed((content) => {
      content.surfaces.push({
        id: 'toy-widget',
        mode: 'owner',
        paths: ['packages/toy/widget/'],
        baseline: ['packages/toy/test/widget-baseline/'],
        criterion: null,
      });
    }),
  },
  {
    name: 'a regression surface added',
    next: changed((content) => {
      content.surfaces.push({
        id: 'toy-wizard',
        mode: 'regression',
        paths: ['packages/toy/wizard/'],
        baseline: ['packages/toy/test/wizard-baseline/'],
        criterion: 'toy-criterion',
      });
    }),
  },
  {
    name: 'a surface path added',
    next: changed((content) => {
      surfaceOf(content, 'toy-theme').paths.push('packages/toy/theme/light/');
    }),
  },
  {
    name: 'a baseline entry added',
    next: changed((content) => {
      surfaceOf(content, 'toy-theme').baseline.push('packages/toy/test/theme-baseline/light/');
    }),
  },
  {
    name: 'protective raised',
    from: unprotected,
    next: base,
  },
  {
    name: 'a risk tag, a criterion test and a surface added at once',
    next: changed((content) => {
      content.risks = ['toy-auth', 'toy-risk', 'toy-z'];
      criterionOf(content, 'toy-visual').tests.push('packages/toy/test/zoom.test.ts');
      content.surfaces.push({
        id: 'toy-widget',
        mode: 'owner',
        paths: ['packages/toy/widget/'],
        baseline: ['packages/toy/test/widget-baseline/'],
        criterion: 'toy-spare',
      });
    }),
  },
];

// Contents that narrow `from` (default: base), one row per narrowing kind of the note: "It narrows
// when it changes scope, drops a risk tag, lowers protective, drops a criterion or a criterion
// test, drops a surface, changes a surface's mode or criterion, or drops a surface path or
// baseline entry. Entries compare as exact strings, so a replaced prefix narrows even when the new
// one covers more."
const narrowings: Step[] = [
  {
    name: 'scope widened by an added entry (any scope change narrows)',
    next: changed((content) => {
      content.scope = ['docs/toy-2.md', 'docs/toy.md', 'packages/toy/'];
    }),
  },
  {
    name: 'scope entry dropped',
    next: changed((content) => {
      content.scope = ['packages/toy/'];
    }),
  },
  {
    name: 'scope prefix replaced by one that covers more',
    next: changed((content) => {
      content.scope = ['docs/toy.md', 'packages/'];
    }),
  },
  {
    name: 'a risk tag dropped',
    next: changed((content) => {
      content.risks = ['toy-risk'];
    }),
  },
  {
    name: 'protective lowered',
    next: unprotected,
  },
  {
    name: 'a criterion dropped',
    next: changed((content) => {
      content.criteria = content.criteria.filter((entry) => entry.id !== 'toy-spare');
    }),
  },
  {
    name: 'a criterion renamed (dropped under its old ID)',
    next: changed((content) => {
      criterionOf(content, 'toy-spare').id = 'toy-substitute';
    }),
  },
  {
    name: 'a criterion test dropped',
    next: changed((content) => {
      criterionOf(content, 'toy-criterion').tests = ['packages/toy/test/alpha.test.ts'];
    }),
  },
  {
    name: 'a criterion test replaced',
    next: changed((content) => {
      criterionOf(content, 'toy-visual').tests = ['packages/toy/test/visual-2.test.ts'];
    }),
  },
  {
    name: 'a surface dropped',
    next: changed((content) => {
      content.surfaces = content.surfaces.filter((entry) => entry.id !== 'toy-theme');
    }),
  },
  {
    name: 'a surface renamed (dropped under its old ID)',
    next: changed((content) => {
      surfaceOf(content, 'toy-theme').id = 'toy-tone';
    }),
  },
  {
    name: 'a surface mode changed from regression to owner',
    next: changed((content) => {
      surfaceOf(content, 'toy-screen').mode = 'owner';
    }),
  },
  {
    name: 'a surface mode changed from owner to regression',
    next: changed((content) => {
      const surface = surfaceOf(content, 'toy-theme');
      surface.mode = 'regression';
      surface.criterion = 'toy-visual';
    }),
  },
  {
    name: 'a regression surface criterion changed',
    next: changed((content) => {
      surfaceOf(content, 'toy-screen').criterion = 'toy-criterion';
    }),
  },
  {
    name: 'an owner surface criterion changed from null to an ID',
    next: changed((content) => {
      surfaceOf(content, 'toy-theme').criterion = 'toy-visual';
    }),
  },
  {
    name: 'a surface path dropped',
    next: changed((content) => {
      surfaceOf(content, 'toy-screen').paths = ['packages/toy/ui/'];
    }),
  },
  {
    name: 'a surface path replaced by a prefix that covers more',
    next: changed((content) => {
      surfaceOf(content, 'toy-theme').paths = ['packages/toy/theme/'];
    }),
  },
  {
    name: 'a baseline entry dropped',
    next: changed((content) => {
      surfaceOf(content, 'toy-screen').baseline = ['packages/toy/test/baseline/screen/'];
    }),
  },
  {
    name: 'a baseline entry replaced by a prefix that covers more',
    next: changed((content) => {
      surfaceOf(content, 'toy-theme').baseline = ['packages/toy/test/theme-baseline/'];
    }),
  },
];

function pairOf(step: Step, authorizer: Authorizer = architect): Revision[] {
  return chainOf([
    [step.from ?? base, architect],
    [step.next, authorizer],
  ]);
}

for (const step of addenda) {
  test(`isAddendum: ${step.name} only adds`, () => {
    const [first, second] = pairOf(step);
    assert.equal(isAddendum(first!.head, second!.head), true);
  });
  test(`isAddendum: the reverse of "${step.name}" narrows`, () => {
    const [first, second] = chainOf([
      [step.next, architect],
      [step.from ?? base, architect],
    ]);
    assert.equal(isAddendum(first!.head, second!.head), false);
  });
  test(`resolveChain: ${step.name} by the architect is the contract`, () => {
    assertResolution(pairOf(step, architect), 'M9.1', approvers, authorizedAt(2));
  });
  test(`resolveChain: ${step.name} by a listed approver is the contract`, () => {
    assertResolution(pairOf(step, listedApprover), 'M9.1', approvers, authorizedAt(2));
  });
  test(`resolveChain: ${step.name} by an unlisted approver is approver_unlisted`, () => {
    assertResolution(pairOf(step, unlistedApprover), 'M9.1', approvers, unlistedAt(2));
  });
}

for (const step of narrowings) {
  test(`isAddendum: ${step.name} narrows`, () => {
    const [first, second] = pairOf(step);
    assert.equal(isAddendum(first!.head, second!.head), false);
  });
  test(`resolveChain: ${step.name} by the architect is narrowing_unapproved`, () => {
    assertResolution(pairOf(step, architect), 'M9.1', approvers, unapprovedAt(2));
  });
  test(`resolveChain: ${step.name} by a listed approver is the contract`, () => {
    assertResolution(pairOf(step, listedApprover), 'M9.1', approvers, authorizedAt(2));
  });
  test(`resolveChain: ${step.name} by an unlisted approver is not authorized`, () => {
    // Two rules meet here (an unlisted approver, a narrowing without a listed approver); the note
    // does not order them, so either reason is accepted.
    assertResolution(pairOf(step, unlistedApprover), 'M9.1', approvers, {
      outcome: 'unauthorized',
      reasons: ['approver_unlisted', 'narrowing_unapproved'],
      revision: 2,
    });
  });
}

test('isAddendum: an identical content only adds (nothing narrows)', () => {
  const [first, second] = chainOf([
    [base, architect],
    [base, architect],
  ]);
  assert.equal(isAddendum(first!.head, second!.head), true);
});

const riskAdded = addenda[0]!.next;
const surfaceAdded = addenda[3]!.next;
const riskDropped = narrowings[3]!.next;
const surfaceDropped = narrowings[9]!.next;

type ChainCase = {
  name: string;
  revisions: () => Revision[];
  package?: string;
  approvers?: readonly string[];
  expected: Expected;
};
const chainCases: ChainCase[] = [
  {
    name: 'a single revision 1 by the architect is the contract',
    revisions: () => chainOf([[base, architect]]),
    expected: authorizedAt(1),
  },
  {
    name: 'a revision 1 by an architect without a profile is the contract',
    revisions: () => chainOf([[base, anonymousArchitect]]),
    expected: authorizedAt(1),
  },
  {
    name: 'a revision 1 by a listed approver is the contract',
    revisions: () => chainOf([[base, listedApprover]]),
    expected: authorizedAt(1),
  },
  {
    name: 'an approver listed in another case counts (lower-case account, mixed-case list)',
    revisions: () => chainOf([[base, listedApprover]]),
    approvers: ['TOY-OWNER'],
    expected: authorizedAt(1),
  },
  {
    name: 'an approver listed in another case counts (upper-case account, lower-case list)',
    revisions: () => chainOf([[base, listedInOtherCase]]),
    expected: authorizedAt(1),
  },
  {
    name: 'a revision 1 by an unlisted approver is approver_unlisted',
    revisions: () => chainOf([[base, unlistedApprover]]),
    expected: unlistedAt(1),
  },
  {
    name: 'an approver whose name only extends a listed one is unlisted',
    revisions: () => chainOf([[base, listedApprover]]),
    approvers: ['toy-owner2'],
    expected: unlistedAt(1),
  },
  {
    name: 'with an empty approver list an approver authorizer is unlisted',
    revisions: () => chainOf([[base, listedApprover]]),
    approvers: [],
    expected: unlistedAt(1),
  },
  {
    name: 'with an empty approver list the architect still authorizes a first revision',
    revisions: () => chainOf([[base, architect]]),
    approvers: [],
    expected: authorizedAt(1),
  },
  {
    name: 'a whole chain of three addenda resolves to revision 3',
    revisions: () =>
      chainOf([
        [base, architect],
        [riskAdded, listedApprover],
        [changed((content) => content.risks.push('toy-z'), riskAdded), anonymousArchitect],
      ]),
    expected: authorizedAt(3),
  },
  {
    name: 'the stored order does not matter: a reversed whole chain resolves to revision 3',
    revisions: () =>
      chainOf([
        [base, architect],
        [riskAdded, architect],
        [changed((content) => content.risks.push('toy-z'), riskAdded), architect],
      ]).reverse(),
    expected: authorizedAt(3),
  },
  {
    name: 'a gap: revisions 1 and 3 without 2 break the chain',
    revisions: () => {
      const whole = chainOf([
        [base, architect],
        [riskAdded, architect],
        [changed((content) => content.risks.push('toy-z'), riskAdded), architect],
      ]);
      return [whole[0]!, whole[2]!];
    },
    expected: broken(),
  },
  {
    name: 'a missing revision 1 breaks the chain',
    revisions: () =>
      chainOf([
        [base, architect],
        [riskAdded, architect],
      ]).slice(1),
    expected: broken(),
  },
  {
    // The note does not say which revision a broken chain names, so only the reason is checked.
    name: 'two heads with revision 2 break the chain',
    revisions: () => {
      const whole = chainOf([
        [base, architect],
        [riskAdded, architect],
      ]);
      const twin = stored(headOf(surfaceAdded, 2, whole[0]!.digest, architect));
      return [...whole, twin];
    },
    expected: broken(),
  },
  {
    name: 'two heads with revision 1 break the chain',
    revisions: () => [
      ...chainOf([[base, architect]]),
      stored(headOf(riskAdded, 1, null, architect)),
    ],
    expected: broken(),
  },
  {
    name: 'a revision 2 naming a wrong previous digest breaks the chain at revision 2',
    revisions: () => {
      const [first] = chainOf([[base, architect]]);
      const elsewhere = digestOf(assembled(otherPackage, 1, null, architect));
      return [first!, stored(headOf(riskAdded, 2, elsewhere, architect))];
    },
    expected: broken(2),
  },
  {
    name: 'a revision 3 naming revision 1 as previous breaks the chain at revision 3',
    revisions: () => {
      const whole = chainOf([
        [base, architect],
        [riskAdded, architect],
      ]);
      const skipping = changed((content) => content.risks.push('toy-z'), riskAdded);
      return [...whole, stored(headOf(skipping, 3, whole[0]!.digest, architect))];
    },
    expected: broken(3),
  },
  {
    name: 'other packages are ignored: a broken chain of M9.2 beside a whole chain of M9.1',
    revisions: () => [
      ...chainOf([
        [base, architect],
        [riskAdded, architect],
      ]),
      ...chainOf([
        [otherPackage, architect],
        [changed((content) => content.risks.push('toy-z'), otherPackage), architect],
      ]).slice(1),
    ],
    expected: authorizedAt(2),
  },
  {
    name: 'the broken chain of M9.2 is chain_broken when M9.2 is resolved',
    revisions: () => [
      ...chainOf([[base, architect]]),
      ...chainOf([
        [otherPackage, architect],
        [changed((content) => content.risks.push('toy-z'), otherPackage), architect],
      ]).slice(1),
    ],
    package: 'M9.2',
    expected: broken(),
  },
  {
    name: 'other packages are ignored: an unauthorized narrowing of M9.2 beside M9.1',
    revisions: () => [
      ...chainOf([
        [otherPackage, architect],
        [changed((content) => (content.risks = ['toy-risk']), otherPackage), architect],
      ]),
      ...chainOf([[base, architect]]),
    ],
    expected: authorizedAt(1),
  },
  {
    name: 'a head of M9.2 naming the M9.1 revision 1 as previous does not extend M9.1',
    revisions: () => {
      const [first] = chainOf([[base, architect]]);
      const intruder = changed((content) => content.risks.push('toy-z'), otherPackage);
      return [first!, stored(headOf(intruder, 2, first!.digest, architect))];
    },
    expected: authorizedAt(1),
  },
  {
    name: 'a package without a stored revision has none',
    revisions: () => chainOf([[otherPackage, architect]]),
    expected: { outcome: 'none' },
  },
  {
    name: 'an empty store has no contract',
    revisions: () => [],
    expected: { outcome: 'none' },
  },
  {
    name: 'an unauthorized narrowing at revision 2 is not healed by an addendum at revision 3',
    revisions: () =>
      chainOf([
        [base, architect],
        [riskDropped, architect],
        [changed((content) => content.risks.push('toy-z'), riskDropped), architect],
      ]),
    expected: unapprovedAt(2),
  },
  {
    name: 'an approved narrowing at revision 2 followed by an architect addendum at revision 3',
    revisions: () =>
      chainOf([
        [base, architect],
        [riskDropped, listedApprover],
        [changed((content) => content.risks.push('toy-z'), riskDropped), architect],
      ]),
    expected: authorizedAt(3),
  },
  {
    name: 'a revision narrows against its predecessor: dropping a risk tag that revision 2 added',
    revisions: () =>
      chainOf([
        [base, architect],
        [riskAdded, architect],
        [base, architect],
      ]),
    expected: unapprovedAt(3),
  },
  {
    name: 'the same drop of a tag added at revision 2 counts with a listed approver',
    revisions: () =>
      chainOf([
        [base, architect],
        [riskAdded, architect],
        [base, listedApprover],
      ]),
    expected: authorizedAt(3),
  },
  {
    name: 'an unauthorized removal of a risk tag never resolves as authorized',
    revisions: () =>
      chainOf([
        [base, architect],
        [riskDropped, anonymousArchitect],
      ]),
    expected: unapprovedAt(2),
  },
  {
    name: 'an unauthorized removal of a surface never resolves as authorized',
    revisions: () =>
      chainOf([
        [base, architect],
        [surfaceDropped, anonymousArchitect],
      ]),
    expected: unapprovedAt(2),
  },
  {
    name: 'an authorized addendum resolves to the new revision',
    revisions: () =>
      chainOf([
        [base, architect],
        [surfaceAdded, anonymousArchitect],
      ]),
    expected: authorizedAt(2),
  },
  {
    name: 'a narrowing approved by an approver listed in another case counts',
    revisions: () =>
      chainOf([
        [base, architect],
        [surfaceDropped, listedInOtherCase],
      ]),
    expected: authorizedAt(2),
  },
  {
    name: 'an unlisted approver at revision 3 of an otherwise whole chain',
    revisions: () =>
      chainOf([
        [base, architect],
        [riskAdded, architect],
        [changed((content) => content.risks.push('toy-z'), riskAdded), unlistedApprover],
      ]),
    expected: unlistedAt(3),
  },
  {
    name: 'an unlisted approver at revision 1 taints the whole chain',
    revisions: () =>
      chainOf([
        [base, unlistedApprover],
        [riskAdded, architect],
      ]),
    expected: unlistedAt(1),
  },
];

for (const row of chainCases)
  test(`resolveChain: ${row.name}`, () => {
    assertResolution(
      row.revisions(),
      row.package ?? 'M9.1',
      row.approvers ?? approvers,
      row.expected,
    );
  });

// The version-2 head reader: "revision, an integer from 1, and previous ... null exactly at
// revision 1"; "A model is never an approver"; regression surfaces need a criterion of the same
// head; surfaces sorted by id; paths and baseline sorted and unique.
const someDigest = digestOf({ toy: 'digest' });
const malformedHeads: [string, () => unknown][] = [
  ['revision 1 with a non-null previous', () => assembled(base, 1, someDigest, architect)],
  ['revision 2 with a null previous', () => assembled(riskAdded, 2, null, architect)],
  ['revision 0', () => assembled(base, 0, null, architect)],
  ['a fractional revision', () => assembled(base, 1.5, someDigest, architect)],
  ['a previous that is not a digest', () => assembled(riskAdded, 2, 'toy-previous', architect)],
  [
    'an approver named by a model profile',
    () => assembled(base, 1, null, { role: 'approver', profile: 'toy-profile' } as never),
  ],
  [
    'an architect named by an account',
    () => assembled(base, 1, null, { role: 'architect', account: 'toy-owner' } as never),
  ],
  [
    'an unknown authorizer role',
    () => assembled(base, 1, null, { role: 'owner', account: 'toy-owner' } as never),
  ],
  [
    'a regression surface without a criterion',
    () =>
      assembled(
        changed((content) => (surfaceOf(content, 'toy-screen').criterion = null)),
        1,
        null,
        architect,
      ),
  ],
  [
    'a surface criterion that is no criterion of the head',
    () =>
      assembled(
        changed((content) => (surfaceOf(content, 'toy-screen').criterion = 'toy-missing')),
        1,
        null,
        architect,
      ),
  ],
  [
    'an unknown surface mode',
    () =>
      assembled(
        changed((content) => (surfaceOf(content, 'toy-theme').mode = 'visual' as never)),
        1,
        null,
        architect,
      ),
  ],
  [
    'surfaces not sorted by id',
    () =>
      assembled(
        changed((content) => content.surfaces.reverse()),
        1,
        null,
        architect,
      ),
  ],
  [
    'surface paths not sorted',
    () =>
      assembled(
        changed((content) => surfaceOf(content, 'toy-screen').paths.reverse()),
        1,
        null,
        architect,
      ),
  ],
  [
    'a duplicate baseline entry',
    () =>
      assembled(
        changed(
          (content) =>
            (surfaceOf(content, 'toy-theme').baseline = [
              'packages/toy/test/theme-baseline/dark/',
              'packages/toy/test/theme-baseline/dark/',
            ]),
        ),
        1,
        null,
        architect,
      ),
  ],
  [
    'a version-2 head without surfaces',
    () => {
      const head: Record<string, unknown> = assembled(base, 1, null, architect);
      delete head.surfaces;
      return head;
    },
  ],
  [
    'a version-2 head without an authorizer',
    () => {
      const head: Record<string, unknown> = assembled(base, 1, null, architect);
      delete head.authorizer;
      return head;
    },
  ],
  [
    'a version-1 head that declares surfaces',
    () => {
      const head: Record<string, unknown> = { ...assembled(base, 1, null, architect) };
      head.schemaVersion = 1;
      delete head.revision;
      delete head.previous;
      delete head.authorizer;
      return head;
    },
  ],
];

for (const [name, build] of malformedHeads)
  test(`the version-2 head reader refuses ${name}`, () => {
    assert.throws(
      () => parseVerifyRecord(canonicalText(build()), 'contract-head'),
      (error) => error instanceof VerifyRecordRefusal,
    );
  });

test('the version-2 head reader takes an explicit empty surface list and an owner surface with an ID', () => {
  headOf(
    changed((content) => (content.surfaces = [])),
    1,
    null,
    architect,
  );
  headOf(
    changed((content) => (surfaceOf(content, 'toy-theme').criterion = 'toy-spare')),
    1,
    null,
    architect,
  );
});

const versionOneText = canonicalText({
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'M9.1',
  scope: ['docs/toy.md', 'packages/toy/'],
  risks: ['toy-risk'],
  criteria: [{ id: 'toy-criterion', tests: ['packages/toy/test/alpha.test.ts'] }],
  protective: true,
});

test('checkContract without a store: a version-1 head stays legacy', async () => {
  const head = parseVerifyRecord(versionOneText, 'contract-head');
  const result = (await checkContract(null, head as never, approvers)) as unknown as {
    outcome: string;
  };
  assert.deepEqual(result, { outcome: 'legacy' });
});

test('checkContract without a store: a version-2 head by the architect is contract_unauthorized', async () => {
  const [first] = chainOf([[base, architect]]);
  const result = (await checkContract(null, first!.head as never, approvers)) as unknown as {
    outcome: string;
  };
  assert.deepEqual(result, { outcome: 'refused', reason: 'contract_unauthorized' });
});

test('checkContract without a store: a version-2 head by a listed approver is contract_unauthorized', async () => {
  const [first] = chainOf([[base, listedApprover]]);
  const result = (await checkContract(null, first!.head as never, approvers)) as unknown as {
    outcome: string;
  };
  assert.deepEqual(result, { outcome: 'refused', reason: 'contract_unauthorized' });
});
