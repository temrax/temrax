import assert from 'node:assert/strict';
import test from 'node:test';
import {
  basePlan,
  canonicalText,
  mandatoryGroups,
  planBinding,
  planScaffold,
  readCanonicalRecord,
  recordDigest,
  VerifyRefusal,
  type BasePlanInput,
} from '../src/index.ts';
import {
  buildStep,
  testStep,
  toyContract,
  toyGroups,
  toyInventory,
  toyProfile,
} from './support/world.ts';

const base = 'c'.repeat(40);
function toyInput(overrides: Partial<BasePlanInput> = {}): BasePlanInput {
  return {
    base,
    configuration: { digest: '4'.repeat(64), unknownPolicy: 'broad' },
    adapter: { name: 'toy-stack', version: 1 },
    changed: ['packages/toy/src/alpha.ts', 'docs/toy.md'],
    unknown: [],
    groups: toyGroups(),
    ...overrides,
  };
}
const refused = (action: () => unknown, code: string) =>
  assert.throws(action, (error: unknown) => error instanceof VerifyRefusal && error.code === code);

test('identical inputs give byte-identical base plans, in any input order (REQ-NFR-003)', () => {
  const first = canonicalText(basePlan(toyInput()));
  assert.equal(canonicalText(basePlan(toyInput())), first);
  const permuted = toyInput({
    changed: ['docs/toy.md', 'packages/toy/src/alpha.ts'],
    groups: [...toyGroups()].reverse(),
  });
  assert.equal(canonicalText(basePlan(permuted)), first);
  // A different input is a different plan.
  assert.notEqual(canonicalText(basePlan(toyInput({ changed: ['docs/toy.md'] }))), first);
});

test('the base plan sorts paths, groups and steps and computes identities', () => {
  const plan = basePlan(toyInput());
  assert.deepEqual(plan.changed, ['docs/toy.md', 'packages/toy/src/alpha.ts']);
  assert.deepEqual(
    plan.groups.map((group) => [group.group, group.fixed]),
    [
      ['toy-alpha', false],
      ['toy-beta', false],
      ['toy-build', true],
    ],
  );
  assert.equal(plan.selection, 'complete');
  assert.deepEqual(
    plan.steps.map((step) => step.id),
    [...plan.steps.map((step) => step.id)].sort(),
  );
  // The record reads back through the schema reader as canonical text.
  assert.deepEqual(readCanonicalRecord(canonicalText(plan), 'base-plan'), plan);
});

test('a fixed step makes its group fixed, whatever group the adapter put it in', () => {
  const plan = basePlan(
    toyInput({
      groups: [
        { group: 'toy-mixed', steps: [testStep('packages/toy/test/alpha.test.ts'), buildStep()] },
      ],
    }),
  );
  assert.equal(plan.groups[0]!.fixed, true);
  // The twin without a fixed step is not fixed.
  const twin = basePlan(
    toyInput({
      groups: [{ group: 'toy-mixed', steps: [testStep('packages/toy/test/alpha.test.ts')] }],
    }),
  );
  assert.equal(twin.groups[0]!.fixed, false);
});

test('an unmapped change makes the selection unknown; it must lie within the changed paths', () => {
  const plan = basePlan(toyInput({ unknown: ['docs/toy.md'] }));
  assert.equal(plan.selection, 'unknown');
  assert.deepEqual(plan.unknown, ['docs/toy.md']);
  refused(() => basePlan(toyInput({ unknown: ['elsewhere.txt'] })), 'invalid_plan');
});

test('the base plan refuses duplicate paths, duplicate groups and conflicting step bodies', () => {
  refused(() => basePlan(toyInput({ changed: ['docs/toy.md', 'docs/toy.md'] })), 'invalid_plan');
  refused(() => basePlan(toyInput({ unknown: ['docs/toy.md', 'docs/toy.md'] })), 'invalid_plan');
  refused(
    () =>
      basePlan(toyInput({ groups: [...toyGroups(), { group: 'toy-beta', steps: [buildStep()] }] })),
    'invalid_plan',
  );
  // One identity, two labels: the adapter contradicts itself.
  refused(
    () =>
      basePlan(
        toyInput({
          groups: [
            { group: 'one', steps: [buildStep()] },
            { group: 'two', steps: [buildStep({ label: 'other-label' })] },
          ],
        }),
      ),
    'invalid_plan',
  );
  // The same step twice in one group.
  refused(
    () => basePlan(toyInput({ groups: [{ group: 'one', steps: [buildStep(), buildStep()] }] })),
    'invalid_plan',
  );
  // The same body in two groups is one step.
  const shared = basePlan(
    toyInput({
      groups: [
        { group: 'one', steps: [buildStep()] },
        { group: 'two', steps: [buildStep()] },
      ],
    }),
  );
  assert.equal(shared.steps.length, 1);
});

test('claim 8 at the plan boundary: what the record reader refuses, the plan refuses', () => {
  for (const step of [
    buildStep({ command: { tool: 'toy-compiler', args: ['/etc/passwd'], cwd: '.' } }),
    testStep('packages/toy/test/alpha.test.ts', { testKind: null }),
    buildStep({ members: ['b', 'a'] }),
    buildStep({ label: 'Not An Identifier' }),
  ])
    refused(
      () => basePlan(toyInput({ groups: [{ group: 'one', steps: [step] }] })),
      'invalid_plan',
    );
  refused(() => basePlan(toyInput({ base: 'not-an-object-id' })), 'invalid_plan');
  refused(() => basePlan(toyInput({ adapter: { name: 'toy-stack', version: 0 } })), 'invalid_plan');
  refused(() => basePlan(toyInput({ groups: [{ group: 'empty', steps: [] }] })), 'invalid_plan');
  // The permitted twin plans.
  assert.equal(basePlan(toyInput()).kind, 'base-plan');
});

test('the scaffold lists members per group and binds the inventory; it is deterministic', () => {
  const plan = basePlan(toyInput());
  const binding = planBinding({
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    base,
    contract: toyContract(),
    profile: toyProfile,
    basePlan: plan,
  });
  const inventory = toyInventory(['toy-build', 'toy-beta', 'toy-alpha']);
  const scaffold = planScaffold({ binding, basePlan: plan, inventory });
  assert.deepEqual(
    scaffold.groups.map((group) => [group.group, group.members]),
    [
      ['toy-alpha', ['packages/toy/test/alpha.test.ts']],
      ['toy-beta', ['packages/toy/test/beta.test.ts']],
      ['toy-build', []],
    ],
  );
  assert.deepEqual(
    scaffold.inventory.groups.map((entry) => entry.group),
    ['toy-alpha', 'toy-beta', 'toy-build'],
  );
  assert.equal(
    canonicalText(planScaffold({ binding, basePlan: plan, inventory })),
    canonicalText(scaffold),
  );
  // A binding of another plan, an inventory that misses a group or does not add up refuses.
  refused(
    () =>
      planScaffold({
        binding: { ...binding, basePlan: '0'.repeat(64) },
        basePlan: plan,
        inventory,
      }),
    'invalid_plan',
  );
  refused(
    () =>
      planScaffold({ binding, basePlan: plan, inventory: toyInventory(['toy-build', 'toy-beta']) }),
    'invalid_plan',
  );
  refused(
    () => planScaffold({ binding, basePlan: plan, inventory: { ...inventory, total: 1 } }),
    'invalid_plan',
  );
});

test('the binding names the contract package and the digests of contract and base plan', () => {
  const plan = basePlan(toyInput());
  const contract = toyContract();
  const binding = planBinding({
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    base,
    contract,
    profile: toyProfile,
    basePlan: plan,
  });
  assert.equal(binding.package, 'TOY-1');
  assert.equal(binding.contract, recordDigest(contract));
  assert.equal(binding.basePlan, recordDigest(plan));
  // A plan of another base cannot be bound to this one.
  refused(
    () =>
      planBinding({
        head: 'a'.repeat(40),
        tree: 'b'.repeat(40),
        base: 'd'.repeat(40),
        contract,
        profile: toyProfile,
        basePlan: plan,
      }),
    'invalid_plan',
  );
});

test('mandatory groups: fixed, a risk class of the contract, or every group while unknown', () => {
  const plan = basePlan(toyInput());
  assert.deepEqual(
    [...mandatoryGroups(plan, toyContract())],
    [
      ['toy-alpha', 'risk'],
      ['toy-build', 'fixed'],
    ],
  );
  // A risk class the contract does not name keeps nothing mandatory.
  assert.deepEqual(
    [...mandatoryGroups(plan, toyContract({ risks: [] }))],
    [['toy-build', 'fixed']],
  );
  const unknown = basePlan(toyInput({ unknown: ['docs/toy.md'] }));
  assert.deepEqual(
    [...mandatoryGroups(unknown, toyContract({ risks: [] }))],
    [
      ['toy-alpha', 'unknown'],
      ['toy-beta', 'unknown'],
      ['toy-build', 'fixed'],
    ],
  );
});

test('canonical records: sorted keys, no white space; another byte form is refused as forged', () => {
  const contract = toyContract();
  const text = canonicalText(contract);
  assert.equal(
    text,
    '{"criteria":[],"kind":"contract-head","package":"TOY-1","protective":false,"risks":["toy-risk"],"schemaVersion":1,"scope":["docs/toy.md","packages/toy/"]}',
  );
  assert.deepEqual(readCanonicalRecord(text, 'contract-head'), contract);
  refused(() => readCanonicalRecord(JSON.stringify(contract), 'contract-head'), 'forged_record');
  refused(
    () => readCanonicalRecord(JSON.stringify(contract, null, 2), 'contract-head'),
    'forged_record',
  );
  // Claim 8: an unknown version or an invalid record is refused, never read.
  refused(
    () =>
      readCanonicalRecord(
        canonicalText({ ...contract, schemaVersion: 2 } as never),
        'contract-head',
      ),
    'invalid_plan',
  );
  refused(() => readCanonicalRecord(text, 'base-plan'), 'invalid_plan');
});
