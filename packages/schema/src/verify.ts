import { createHash } from 'node:crypto';
import contractHeadV1 from '../verify-contract-head-v1.schema.json' with { type: 'json' };
import contractHeadV2 from '../verify-contract-head-v2.schema.json' with { type: 'json' };
import stepV1 from '../verify-step-v1.schema.json' with { type: 'json' };
import basePlanV1 from '../verify-base-plan-v1.schema.json' with { type: 'json' };
import planScaffoldV1 from '../verify-plan-scaffold-v1.schema.json' with { type: 'json' };
import planApprovalV1 from '../verify-plan-approval-v1.schema.json' with { type: 'json' };
import planApprovalV3 from '../verify-plan-approval-v3.schema.json' with { type: 'json' };
import planApprovalV2 from '../verify-plan-approval-v2.schema.json' with { type: 'json' };
import dispatchV1 from '../verify-dispatch-v1.schema.json' with { type: 'json' };
import stepRecordV1 from '../verify-step-record-v1.schema.json' with { type: 'json' };
import greenRecordV1 from '../verify-green-record-v1.schema.json' with { type: 'json' };
import markerV1 from '../verify-marker-v1.schema.json' with { type: 'json' };
import markerV2 from '../verify-marker-v2.schema.json' with { type: 'json' };
import knownV1 from '../verify-known-failing-v1.schema.json' with { type: 'json' };
import assignmentV1 from '../verify-aggregate-assignment-v1.schema.json' with { type: 'json' };
import historyIndexV1 from '../verify-history-index-v1.schema.json' with { type: 'json' };
import { compileResultSchema, isRecord } from './schema.ts';
import { decodeJsonText, isUtcTimestamp, readSchemaVersion } from './json-text.ts';
import {
  VerifyRecordRefusal,
  type BasePlan,
  type ContractHead,
  type ContractHeadV2,
  type GreenRecord,
  type HistoryIndex,
  type PathScope,
  type PlanApproval,
  type PlanBinding,
  type PlanScaffold,
  type StepBody,
  type StepRecord,
  type VerifyRecordKind,
  type VerifyRecords,
} from './verify-types.ts';

export * from './verify-types.ts';

type Check = (value: unknown) => boolean;
// Select the closed schema for the exact version of this kind.
const schemas = new Map<VerifyRecordKind, ReadonlyMap<number, Check>>([
  [
    'contract-head',
    new Map([
      [1, compileResultSchema(contractHeadV1)],
      [2, compileResultSchema(contractHeadV2)],
    ]),
  ],
  ['step', new Map([[1, compileResultSchema(stepV1)]])],
  ['base-plan', new Map([[1, compileResultSchema(basePlanV1)]])],
  ['plan-scaffold', new Map([[1, compileResultSchema(planScaffoldV1)]])],
  [
    'plan-approval',
    new Map([
      [1, compileResultSchema(planApprovalV1)],
      [2, compileResultSchema(planApprovalV2)],
      [3, compileResultSchema(planApprovalV3)],
    ]),
  ],
  ['dispatch', new Map([[1, compileResultSchema(dispatchV1)]])],
  ['step-record', new Map([[1, compileResultSchema(stepRecordV1)]])],
  ['green-record', new Map([[1, compileResultSchema(greenRecordV1)]])],
  [
    'marker',
    new Map([
      [1, compileResultSchema(markerV1)],
      [2, compileResultSchema(markerV2)],
    ]),
  ],
  ['history-index', new Map([[1, compileResultSchema(historyIndexV1)]])],
  ['known-failing', new Map([[1, compileResultSchema(knownV1)]])],
  ['aggregate-assignment', new Map([[1, compileResultSchema(assignmentV1)]])],
]);
/** Every record kind, in the order of the design note. */
export const verifyRecordKinds: readonly VerifyRecordKind[] = Object.freeze([...schemas.keys()]);
/** At most 8 MiB of UTF-8, checked on the bytes the text encodes to before it is decoded. */
const maximumRecordBytes = 8 * 1024 * 1024;
// The one definition of the argument token form, shared by every record schema.
const argumentToken = new RegExp(stepV1.$defs.argumentToken.pattern, 'u');
// An own member or output path may be an argument outside the token form only when no tool can read
// it as an option, a response file, a home path, an assignment or a list it splits into parts, and
// it names no variable.
const ownPathArgument = /^(?![-+@~])[^=$%,;\s]*$/u;
const refuse = (code: VerifyRecordRefusal['code']) => new VerifyRecordRefusal(code);

function invalidUnless(condition: boolean): void {
  if (!condition) throw new VerifyRecordRefusal('invalid_document');
}
/** Sorted by JavaScript string order (UTF-16 code units) and free of duplicates. */
function sortedUnique(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1]! < value);
}
function unique(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length;
}
/** Exact sum: counts reach 2^53 - 1, so they are added as big integers. */
function addsUp(parts: readonly number[], total: number): boolean {
  return parts.reduce((sum, part) => sum + BigInt(part), 0n) === BigInt(total);
}
function scopeIsCanonical(scope: PathScope): boolean {
  return scope === 'repository' || sortedUnique(scope);
}
const bindingIds = (binding: PlanBinding) => [binding.head, binding.tree, binding.base];

/**
 * The identity of an obligation (record 0004 decision 4): SHA-256 of its class, test kind, runner,
 * members, command, inputs, outputs and resources in this fixed JSON form. Label, needs, fixed,
 * risks and criteria are not identity.
 */
export function stepIdentity(step: Omit<StepBody, 'id'>): string {
  const identity = [
    'temrax-step-1',
    step.class,
    step.testKind,
    step.runner,
    step.members,
    step.command.tool,
    step.command.args,
    step.command.cwd,
    step.inputs,
    step.outputs,
    step.resources,
  ];
  return createHash('sha256').update(JSON.stringify(identity), 'utf8').digest('hex');
}

/**
 * Whether a step without its identity keeps the step rules: sorted, unique lists; a `test` step
 * names a test kind, a runner and at least one member; only a `test` step may need capture; an
 * argument follows the token grammar, or is exactly one of the step's members or outputs that does
 * not start with `-`, `+`, `@` or `~` and holds no `=`, `$`, `%`, `,`, `;` or whitespace. So no free text, absolute or
 * parent path, response file or variable assignment can enter a command.
 */
export function stepDraftIsCanonical(step: Omit<StepBody, 'id'>): boolean {
  const isTest = step.class === 'test';
  const paths = new Set([...step.members, ...step.outputs]);
  return (
    [step.members, step.outputs, step.resources, step.risks, step.criteria].every(sortedUnique) &&
    scopeIsCanonical(step.inputs) &&
    (step.testKind !== null) === isTest &&
    (step.runner !== null) === isTest &&
    (!isTest || step.members.length > 0) &&
    (!step.needs.capture || isTest) &&
    step.command.args.every(
      (argument) =>
        argumentToken.test(argument) || (paths.has(argument) && ownPathArgument.test(argument)),
    )
  );
}

function checkStepBody(step: StepBody): void {
  const { id, ...draft } = step;
  invalidUnless(stepDraftIsCanonical(draft) && id === stepIdentity(draft));
}

function checkContractHead(head: ContractHead): void {
  invalidUnless(scopeIsCanonical(head.scope) && sortedUnique(head.risks));
  invalidUnless(sortedUnique(head.criteria.map((criterion) => criterion.id)));
  for (const criterion of head.criteria) invalidUnless(sortedUnique(criterion.tests));
  if (head.schemaVersion === 2) checkSurfacesAndRevision(head);
}

function checkSurfacesAndRevision(head: ContractHeadV2): void {
  const criteria = new Set(head.criteria.map((criterion) => criterion.id));
  invalidUnless(sortedUnique(head.surfaces.map((surface) => surface.id)));
  for (const surface of head.surfaces) {
    invalidUnless(sortedUnique(surface.paths) && sortedUnique(surface.baseline));
    // A surface names a criterion of its own head; `regression` runs as one (REQ-PROD-016).
    invalidUnless(surface.criterion === null || criteria.has(surface.criterion));
    invalidUnless(surface.mode !== 'regression' || surface.criterion !== null);
  }
  // The first revision has no predecessor, every later one names exactly one.
  invalidUnless((head.revision === 1) === (head.previous === null));
}

function checkBasePlan(plan: BasePlan): void {
  invalidUnless(sortedUnique(plan.changed) && sortedUnique(plan.unknown));
  const changed = new Set(plan.changed);
  invalidUnless(plan.unknown.every((path) => changed.has(path)));
  // An unmapped input is a selection failure, never a smaller selection (REQ-VERIFY-003).
  invalidUnless(plan.unknown.length === 0 || plan.selection === 'unknown');
  const steps = new Map<string, StepBody>();
  for (const step of plan.steps) {
    checkStepBody(step);
    invalidUnless(!steps.has(step.id));
    steps.set(step.id, step);
  }
  invalidUnless(unique(plan.groups.map((group) => group.group)));
  const grouped = new Set<string>();
  for (const group of plan.groups) {
    invalidUnless(unique(group.steps));
    for (const id of group.steps) {
      const step = steps.get(id);
      invalidUnless(step !== undefined);
      // A group that holds a fixed obligation cannot be deselected (REQ-VERIFY-005).
      invalidUnless(!step!.fixed || group.fixed);
      grouped.add(id);
    }
  }
  invalidUnless(grouped.size === steps.size);
}

function checkScaffold(scaffold: PlanScaffold): void {
  const groups = scaffold.groups.map((group) => group.group);
  invalidUnless(unique(groups));
  for (const group of scaffold.groups)
    invalidUnless(sortedUnique(group.members) && unique(group.steps));
  const { inventory } = scaffold;
  invalidUnless(sortedUnique(inventory.kinds.map((entry) => entry.testKind)));
  invalidUnless(
    addsUp(
      inventory.kinds.map((entry) => entry.cases),
      inventory.total,
    ),
  );
  // The inventory names each group of the scaffold exactly once.
  const counted = inventory.groups.map((entry) => entry.group);
  invalidUnless(unique(counted) && counted.length === groups.length);
  invalidUnless(counted.every((group) => groups.includes(group)));
}

const excludeReasons: ReadonlySet<string> = new Set(['unaffected', 'covered']);

function checkApproval(approval: PlanApproval): void {
  invalidUnless(unique(approval.decisions.map((decision) => decision.group)));
  for (const decision of approval.decisions) {
    invalidUnless(excludeReasons.has(decision.reason) === (decision.decision === 'exclude'));
    invalidUnless(unique(decision.evidence.map((entry) => entry.path + '\n' + entry.line)));
  }
  // A team approval names the architect's model profile (REQ-VERIFY-024).
  invalidUnless(approval.mode !== 'team' || approval.approver.profile !== null);
  invalidUnless((approval.growth.approver !== null) === (approval.growth.decision === 'approved'));
  if (approval.schemaVersion === 3 && approval.growth.approver !== null)
    invalidUnless(
      approval.growth.approver.account.toLowerCase() === approval.approver.account.toLowerCase(),
    );
  if (approval.schemaVersion === 1 || approval.subject === null) return;
  // A confirmation is the architect role's, with its model profile, for the predicted merge of its
  // subject: the binding's base and tree are the subject's (REQ-VERIFY-024).
  invalidUnless(approval.approver.role === 'architect' && approval.approver.profile !== null);
  invalidUnless(
    approval.binding.base === approval.subject.base &&
      approval.binding.tree === approval.subject.tree,
  );
}

function checkStepRecord(record: StepRecord): void {
  if (record.origin === 'reused') {
    invalidUnless(record.receipt === null && record.original !== null);
    invalidUnless(record.outcome === 'passed');
    return;
  }
  invalidUnless(record.receipt !== null && record.original === null);
  const { cases, exit, report } = record.receipt;
  if (cases !== null) {
    invalidUnless(record.class === 'test');
    invalidUnless(addsUp([cases.passed, cases.failed, cases.skipped], cases.total));
  }
  if (record.outcome !== 'passed') return;
  invalidUnless(exit === 0);
  // A run without a usable result or cases cannot pass (claim 18).
  if (record.class === 'test')
    invalidUnless(report !== null && cases !== null && cases.passed > 0 && cases.failed === 0);
}

function checkGreenRecord(green: GreenRecord): void {
  invalidUnless(sortedUnique(green.steps.map((entry) => entry.step)));
  invalidUnless(unique(green.steps.map((entry) => entry.record)));
}

function checkHistoryIndex(index: HistoryIndex): void {
  // Entries are keyed by package, then scaffold digest, compared as a pair; a scaffold is kept once.
  invalidUnless(
    index.entries.every((entry, at) => {
      if (at === 0) return true;
      const previous = index.entries[at - 1]!;
      return (
        previous.package < entry.package ||
        (previous.package === entry.package && previous.scaffold < entry.scaffold)
      );
    }),
  );
  invalidUnless(unique(index.entries.map((entry) => entry.scaffold)));
  for (const entry of index.entries) {
    invalidUnless(sortedUnique(entry.steps.map((step) => step.step)));
    invalidUnless(unique(entry.steps.map((step) => step.record)));
    invalidUnless(unique(entry.steps.map((step) => step.dispatch)));
    invalidUnless(Number.isSafeInteger(Number(entry.run.id)));
  }
  invalidUnless(sortedUnique(index.recordTips.map((tip) => tip.ref)));
}

function objectIds(record: VerifyRecords[VerifyRecordKind]): string[] {
  switch (record.kind) {
    case 'base-plan':
      return [record.base];
    case 'plan-approval':
      return [
        ...bindingIds(record.binding),
        ...(record.schemaVersion !== 1 && record.subject !== null
          ? [record.subject.base, record.subject.head, record.subject.tree]
          : []),
      ];
    case 'plan-scaffold':
    case 'dispatch':
    case 'green-record':
      return bindingIds(record.binding);
    case 'step-record':
      return record.original === null
        ? []
        : [record.original.head, record.original.tree, record.original.base];
    case 'marker':
      return [
        record.lastGreen,
        record.running?.candidate,
        record.schemaVersion === 2 ? record.start : null,
      ].filter((id) => typeof id === 'string');
    case 'history-index':
      return record.recordTips.flatMap((tip) => (tip.commit === null ? [] : [tip.commit]));
    default:
      return [];
  }
}

function timestamps(record: VerifyRecords[VerifyRecordKind]): string[] {
  switch (record.kind) {
    case 'aggregate-assignment':
      return [record.validFrom, record.validUntil];
    case 'plan-approval':
      return [record.approvedAt];
    case 'dispatch':
      return [record.startedAt];
    case 'step-record':
      return record.receipt === null ? [] : [record.receipt.endedAt];
    case 'green-record':
      return [record.finishedAt];
    case 'marker':
      return [record.updatedAt, ...(record.running === null ? [] : [record.running.since])];
    case 'history-index':
      return record.entries.map((entry) => entry.finishedAt);
    default:
      return [];
  }
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (isRecord(value)) return Object.values(value).flatMap(strings);
  return [];
}

const semantics: { readonly [K in VerifyRecordKind]?: (record: VerifyRecords[K]) => void } = {
  'contract-head': checkContractHead,
  step: checkStepBody,
  'base-plan': checkBasePlan,
  'plan-scaffold': checkScaffold,
  'plan-approval': checkApproval,
  'step-record': checkStepRecord,
  'green-record': checkGreenRecord,
  'known-failing': (record) => {
    invalidUnless(
      sortedUnique(
        record.failures.map(({ step, member, case: id }) => [step, member, id].join('\0')),
      ),
    );
  },
  'aggregate-assignment': (record) => {
    invalidUnless(scopeIsCanonical(record.scope));
    invalidUnless(Date.parse(record.validFrom) < Date.parse(record.validUntil));
    invalidUnless(
      !record.target.includes('..') &&
        record.target
          .split('/')
          .every(
            (part) =>
              part !== '' &&
              !part.startsWith('.') &&
              !part.endsWith('.') &&
              !part.endsWith('.lock'),
          ),
    );
  },
  marker: (record) => {
    if (record.schemaVersion === 1) return;
    invalidUnless(record.lastGreen === null || record.start === record.lastGreen);
    if (record.running) {
      invalidUnless(record.running.since === record.updatedAt);
      invalidUnless(record.running.candidate !== record.start);
    }
  },
  'history-index': checkHistoryIndex,
};

function checkSemantics<K extends VerifyRecordKind>(record: VerifyRecords[K]): void {
  // Every string is well-formed Unicode; a lone surrogate names no file and no value.
  invalidUnless(strings(record).every((value) => value.isWellFormed()));
  invalidUnless(timestamps(record).every(isUtcTimestamp));
  // One repository uses one object format: all Git object IDs of a record share a length.
  invalidUnless(new Set(objectIds(record).map((id) => id.length)).size <= 1);
  (semantics[record.kind as K] as ((value: VerifyRecords[K]) => void) | undefined)?.(record);
}

/**
 * Reads one verify record of the named kind exactly: size, JSON syntax, duplicate and reserved
 * keys, fixed secret shapes, the exact `schemaVersion` token, `kind`, the closed structure, then
 * the rules of the design note. Anything else refuses; a refused record is never read as empty.
 */
export function parseVerifyRecord<K extends VerifyRecordKind>(
  text: string,
  kind: K,
): VerifyRecords[K] {
  const versions = schemas.get(kind);
  if (versions === undefined) throw new TypeError('Unknown verify record kind');
  if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > maximumRecordBytes)
    throw new VerifyRecordRefusal('invalid_document');
  const document = decodeJsonText(text, maximumRecordBytes, refuse);
  const version = readSchemaVersion(document, [...versions.keys()], refuse);
  invalidUnless(isRecord(document) && document.kind === kind && versions.get(version)!(document));
  const record: VerifyRecords[K] = JSON.parse(text);
  checkSemantics<K>(record);
  return record;
}
