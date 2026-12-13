// Counter-test of the published records, with an oracle written from the design note
// docs/design/published-records.md alone (and the record forms of governance-records.md and
// config-v5-contract-head-v2.md). From a description of the store states the oracle derives the
// answer of checkPublishedRecords; each state is realized in a temporary repository, by the real
// writers where it is valid and by hand where it is not, and the real check must give that answer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import type { TestContext } from 'node:test';
import type { EffectiveConfig } from '@temrax/core/config';
import { canonicalGovernanceText } from '@temrax/schema/governance';
import type { Acceptance, ContractChoice, RoleResult, Verdict } from '@temrax/schema/governance';
import { parseVerifyRecord } from '@temrax/schema/verify';
import type { ContractHeadV2 } from '@temrax/schema/verify';
import { canonicalText, gitGovernanceStore, sha256, storeContract } from '@temrax/verify';
import { checkPublishedRecords, writeContractChoice } from '../../src/index.ts';
import type { PublishedAnswer, PublishedTip } from '../../src/index.ts';
import { copyRepository, gateRepository } from './repository.ts';
import type { GateRepository } from './repository.ts';
import {
  acceptance,
  configOf,
  contractHead,
  digestOf,
  roleResult,
  subject,
  verdict,
} from './world.ts';

// ---------------------------------------------------------------------------------------------
// The note's facts

export const refs = {
  verdicts: 'refs/temrax/verdicts',
  results: 'refs/temrax/results',
  choices: 'refs/temrax/choices',
  contracts: 'refs/temrax/contracts',
  acceptances: 'refs/temrax/acceptances',
} as const;

type StoreKind = 'verdict' | 'role-result' | 'contract-choice' | 'contract-head' | 'plan-approval';

/** Each store's exact message and its line end. */
export const messages: Readonly<Record<StoreKind, string>> = {
  verdict: 'temrax verdict\n',
  'role-result': 'temrax role-result\n',
  'contract-choice': 'temrax contract-choice\n',
  'contract-head': 'temrax contract revision\n',
  'plan-approval': 'temrax plan approval\n',
};

/** The allow-list: three fixed refs, the configuration's contract ref and its approval ref. */
function listed(contractRef: string): readonly (readonly [string, StoreKind])[] {
  return [
    [refs.verdicts, 'verdict'],
    [refs.results, 'role-result'],
    [refs.choices, 'contract-choice'],
    [contractRef, 'contract-head'],
    ['refs/temrax/approvals', 'plan-approval'],
  ];
}

export const approvers = ['Owner-One'] as const;

// ---------------------------------------------------------------------------------------------
// The records a state may hold, by label

type RecordKind = StoreKind | 'acceptance';
type Authorizer = 'architect' | { readonly account: string };

interface RecordSpec {
  readonly kind: RecordKind;
  /** Governance records: the repository, the subject's unless given. */
  readonly repository?: string;
  /** A field the schema does not list, so the reader refuses the record. */
  readonly extraField?: boolean;
  /** Choices: the head and the label of the contract named, or `unstored`. */
  readonly head?: string;
  readonly contract?: string;
  /** Contract heads: package, revision, predecessor's label, change and authorizer. */
  readonly package?: string;
  readonly revision?: number;
  readonly after?: string;
  readonly change?: 'first' | 'adds' | 'narrows';
  readonly authorizer?: Authorizer;
}

export const headA = digestOf('head A').slice(0, 40);
export const headB = digestOf('head B').slice(0, 40);
const otherRepository = 'other/demo';

const head = (
  pkg: string,
  revision: number,
  change: 'first' | 'adds' | 'narrows',
  authorizer: Authorizer,
  after?: string,
): RecordSpec => ({
  kind: 'contract-head',
  package: pkg,
  revision,
  change,
  authorizer,
  ...(after === undefined ? {} : { after }),
});

const catalogue: Readonly<Record<string, RecordSpec>> = {
  v1: { kind: 'verdict' },
  v2: { kind: 'verdict' },
  v3: { kind: 'verdict' },
  vF: { kind: 'verdict', repository: otherRepository },
  vX: { kind: 'verdict', extraField: true },
  r1: { kind: 'role-result' },
  r2: { kind: 'role-result' },
  rF: { kind: 'role-result', repository: otherRepository },
  rX: { kind: 'role-result', extraField: true },
  k1: head('demo', 1, 'first', 'architect'),
  k1a: head('demo', 1, 'first', { account: 'Owner-One' }),
  k1b: head('demo', 1, 'adds', 'architect'),
  k2: head('demo', 2, 'adds', 'architect', 'k1'),
  k2a: head('demo', 2, 'adds', { account: 'owner-one' }, 'k1'),
  k2u: head('demo', 2, 'adds', { account: 'Guest' }, 'k1'),
  k2approved: head('demo', 2, 'narrows', { account: 'Owner-One' }, 'k1'),
  brokenAfterGuest: head('demo', 3, 'adds', 'architect', 'k1'),
  narrowerAfterGuest: head('demo', 3, 'narrows', 'architect', 'k2u'),
  k2n: head('demo', 2, 'narrows', 'architect', 'k1'),
  k2o: head('demo', 2, 'adds', 'architect'),
  k3: head('other', 1, 'first', 'architect'),
  cA1: { kind: 'contract-choice', head: headA, contract: 'k1' },
  cA2: { kind: 'contract-choice', head: headA, contract: 'k2' },
  cB1: { kind: 'contract-choice', head: headB, contract: 'k1' },
  cB2: { kind: 'contract-choice', head: headB, contract: 'k2' },
  cB3: { kind: 'contract-choice', head: headB, contract: 'k3' },
  cF: { kind: 'contract-choice', head: headA, contract: 'k1', repository: otherRepository },
  cX: { kind: 'contract-choice', head: headA, contract: 'k1', extraField: true },
  cU: { kind: 'contract-choice', head: headA, contract: 'unstored' },
  a1: { kind: 'acceptance' },
};

function specOf(label: string): RecordSpec {
  const spec = catalogue[label];
  if (spec === undefined) throw new Error(`unknown record ${label}`);
  return spec;
}

/** JSON with sorted keys and no white space, for records the readers must refuse. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function contractOf(label: string): ContractHeadV2 {
  const spec = specOf(label);
  const prior = spec.after === undefined ? undefined : contractOf(spec.after);
  const start = prior ?? { ...contractHead(), package: spec.package ?? 'demo' };
  const revision = spec.revision ?? 1;
  const criteria =
    spec.change === 'adds'
      ? start.criteria.map((criterion) => ({
          ...criterion,
          tests: [...criterion.tests, `test/extra-${revision}.test.ts`].sort(),
        }))
      : start.criteria;
  const surfaces =
    spec.change === 'narrows'
      ? start.surfaces.filter((surface) => surface.id !== 'screens')
      : start.surfaces;
  const previous =
    prior !== undefined
      ? sha256(canonicalText(prior))
      : revision === 1
        ? null
        : digestOf('no such revision');
  const authorizer =
    typeof spec.authorizer === 'object'
      ? { role: 'approver', account: spec.authorizer.account }
      : { role: 'architect', profile: null };
  const built = { ...start, criteria, surfaces, revision, previous, authorizer };
  return parseVerifyRecord(JSON.stringify(built), 'contract-head') as ContractHeadV2;
}

export const contractDigestOf = (label: string) =>
  label === 'unstored'
    ? digestOf('a contract nobody stored')
    : sha256(canonicalText(contractOf(label)));

type GovernanceValue = Verdict | RoleResult | ContractChoice | Acceptance;

export function governanceRecordOf(label: string): GovernanceValue {
  const spec = specOf(label);
  const repository = spec.repository ?? subject.repository;
  switch (spec.kind) {
    case 'verdict':
      return verdict({ job: `job-${label}`, repository });
    case 'role-result':
      return roleResult({ job: `job-${label}`, repository });
    case 'contract-choice':
      return {
        schemaVersion: 1,
        kind: 'contract-choice',
        repository,
        pullRequest: subject.pullRequest,
        head: spec.head ?? headA,
        contract: contractDigestOf(spec.contract ?? 'k1'),
      };
    case 'acceptance':
      return acceptance();
    case 'contract-head':
      throw new Error(`${label} is a contract head`);
    case 'plan-approval':
      throw new Error(`${label} is a plan approval`);
  }
}

function textOf(label: string): string {
  const spec = specOf(label);
  if (spec.kind === 'contract-head') return canonicalText(contractOf(label));
  const record = governanceRecordOf(label);
  return spec.extraField
    ? canonical({ ...record, note: 'extra' })
    : canonicalGovernanceText(record);
}

const digestOfLabel = (label: string) => sha256(textOf(label));

// ---------------------------------------------------------------------------------------------
// Store states

interface CommitSpec {
  /** The labels of the records the commit's tree holds. */
  readonly records: readonly string[];
  /** `writer`: the real writer adds the one new record; `hand` (default): built by hand. */
  readonly by?: 'writer' | 'hand';
  readonly identity?: 'stores' | 'other-author' | 'other-committer';
  /** The exact message, the store's message and its line end unless given. */
  readonly message?: string;
  readonly encodingHeader?: boolean;
  /** A second parent: a store-form root commit holding the first parent's records. */
  readonly merge?: boolean;
  /** An entry not named by a digest beside the records. */
  readonly strayEntry?: boolean;
}

interface StoreSpec {
  readonly chain: readonly CommitSpec[];
  /** The ref names a blob instead of a commit. */
  readonly blobRef?: boolean;
}

export interface State {
  readonly name: string;
  readonly stores: Readonly<Record<string, StoreSpec>>;
  /** Check the same tips again under a later base's list. */
  readonly laterApprovers?: readonly string[];
  /** The configuration's `evidence.git.contractRef`, the default unless given. */
  readonly contractRef?: string;
  /** Further content outside the published refs. */
  readonly setup?: (repository: GateRepository) => void;
}

type Expected =
  | {
      readonly status: 'checked';
      readonly tips: readonly PublishedTip[];
      readonly counts: Readonly<Record<string, number>>;
      readonly unauthorizedContracts: ReadonlyMap<string, unknown>;
    }
  | {
      readonly status: 'refused';
      readonly code: string;
      readonly ref: string | null;
      /** Texts the refusal's detail names (the store's reason, a digest, a reader code). */
      readonly mentions: readonly string[];
    };

// ---------------------------------------------------------------------------------------------
// The oracle

function refusal(code: string, ref: string | null, mentions: readonly string[] = []): Expected {
  return { status: 'refused', code, ref, mentions };
}

function inStoreForm(commit: CommitSpec, kind: StoreKind): boolean {
  if (commit.by === 'writer') return true;
  return (
    (commit.identity ?? 'stores') === 'stores' &&
    (commit.message ?? messages[kind]) === messages[kind] &&
    !commit.encodingHeader &&
    !commit.merge &&
    !commit.strayEntry
  );
}

type LabeledRecord = RecordSpec & { label: string };

/** A structural fault anywhere in a chain blocks the store, regardless of membership. */
function chainsIntact(heads: readonly LabeledRecord[]): boolean {
  const packages = new Set(heads.map((spec) => spec.package));
  for (const name of packages) {
    const chain = heads.filter((spec) => spec.package === name);
    for (let revision = 1; revision <= chain.length; revision += 1) {
      const at = chain.filter((spec) => spec.revision === revision);
      if (at.length !== 1) return false;
      const current = at[0]!;
      if (revision > 1) {
        const before = chain.find((spec) => spec.revision === revision - 1);
        if (before === undefined || current.after !== before.label) return false;
      }
      if (current.change === 'narrows' && current.authorizer === 'architect') return false;
    }
  }
  return true;
}

/** Derive disqualified packages from the declared accounts, then cover all their revisions. */
function disqualifiedContracts(
  heads: readonly LabeledRecord[],
  accounts: readonly string[],
  ref: string,
) {
  const listed = new Set(accounts.map((account) => account.toLowerCase()));
  const firstUnlisted = new Map<string, number>();
  for (const { authorizer, package: name, revision } of heads) {
    if (typeof authorizer !== 'object' || listed.has(authorizer.account.toLowerCase())) continue;
    firstUnlisted.set(name!, Math.min(firstUnlisted.get(name!) ?? Infinity, revision!));
  }
  const blocked = new Map<string, unknown>();
  for (const { package: name, label } of heads) {
    const revision = firstUnlisted.get(name!);
    if (revision === undefined) continue;
    blocked.set(digestOf(canonical(contractOf(label))), {
      code: 'contract_chain_unauthorized',
      ref,
      detail: { package: name, revision, reason: 'approver_unlisted' },
    });
  }
  return blocked;
}

/** The answer the note gives for a state whose refs were realized with these tips. */
function oracle(
  state: State,
  realized: ReadonlyMap<string, string>,
  accounts: readonly string[],
): Expected {
  const contractRef = state.contractRef ?? refs.contracts;
  const held = new Map<string, LabeledRecord[]>();
  // Each published store alone: its ref, every commit's form, growth, and its reader.
  for (const [ref, kind] of listed(contractRef)) {
    const store = state.stores[ref];
    if (store === undefined) {
      held.set(ref, []);
      continue;
    }
    if (store.blobRef) return refusal('store_refused', ref, ['store_broken']);
    const tip = store.chain.at(-1);
    if (tip === undefined) throw new Error('a store has a chain');
    if (store.chain.some((commit) => !inStoreForm(commit, kind))) {
      return refusal('store_refused', ref, ['store_broken']);
    }
    if (
      store.chain.some((commit) => commit.records.some((label) => !tip.records.includes(label)))
    ) {
      return refusal('store_refused', ref, ['store_broken']);
    }
    const records = tip.records.map((label) => ({ ...specOf(label), label }));
    for (const record of records) {
      if (record.kind !== kind || record.extraField) {
        // The note: `record_unreadable` with the record's digest and the reader's code.
        const reader = ['invalid_document'];
        return refusal('store_refused', ref, [
          'record_unreadable',
          digestOfLabel(record.label),
          ...reader,
        ]);
      }
    }
    held.set(ref, records);
  }
  // Across the records: repository, one choice per head, the contract chains.
  for (const [ref, kind] of listed(contractRef)) {
    // Contract heads and the approval store's records name no repository.
    if (kind === 'contract-head' || kind === 'plan-approval') continue;
    const foreign = (held.get(ref) ?? []).some(
      (record) => (record.repository ?? subject.repository) !== subject.repository,
    );
    if (foreign) return refusal('foreign_record', ref);
  }
  const choices = held.get(refs.choices) ?? [];
  const heads = new Set(choices.map((choice) => choice.head));
  if (heads.size !== choices.length) return refusal('choice_conflict', refs.choices);
  const contracts = held.get(contractRef) ?? [];
  if (!chainsIntact(contracts)) return refusal('contract_chain_unauthorized', contractRef);
  const order = listed(contractRef)
    .map(([ref]) => ref)
    .sort();
  return {
    status: 'checked',
    tips: order.map((ref) => ({ ref, commit: realized.get(ref) ?? null })),
    counts: Object.fromEntries(order.map((ref) => [ref, (held.get(ref) ?? []).length])),
    unauthorizedContracts: disqualifiedContracts(contracts, accounts, contractRef),
  };
}

// ---------------------------------------------------------------------------------------------
// Realizing a state

const cleanEnvironment: NodeJS.ProcessEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

export function gitIn(
  repository: GateRepository,
  args: readonly string[],
  input?: string,
  env: NodeJS.ProcessEnv = cleanEnvironment,
): string {
  return execFileSync(repository.git.git, ['-C', repository.git.repository, ...args], {
    encoding: 'utf8',
    env,
    ...(input === undefined ? {} : { input }),
  }).trim();
}

export const tipOf = (repository: GateRepository, ref: string) =>
  gitIn(repository, ['show-ref', '--verify', '--hash', ref]);

export function treeOf(
  repository: GateRepository,
  labels: readonly string[],
  stray: boolean,
): string {
  const lines = labels.map((label) => {
    const text = textOf(label);
    const blob = gitIn(repository, ['hash-object', '-w', '--stdin'], text);
    return `100644 blob ${blob}\t${sha256(text)}`;
  });
  if (stray) {
    const blob = gitIn(repository, ['hash-object', '-w', '--stdin'], 'stray\n');
    lines.push(`100644 blob ${blob}\tnotes.txt`);
  }
  return gitIn(repository, ['mktree'], lines.length === 0 ? '' : lines.join('\n') + '\n');
}

let clock = 0;
const storesPerson = { name: 'Temrax verify', email: 'verify@temrax.invalid' };
const otherPerson = { name: 'Toy Author', email: 'toy@example.invalid' };

/** A commit written by hand with `git commit-tree`, the message read exactly from stdin. */
export function commitByHand(
  repository: GateRepository,
  tree: string,
  parents: readonly string[],
  form: Pick<CommitSpec, 'identity' | 'encodingHeader'> & { readonly message: string },
): string {
  clock += 1;
  const date = `@${1765270000 + clock} +0000`;
  const author = form.identity === 'other-author' ? otherPerson : storesPerson;
  const committer = form.identity === 'other-committer' ? otherPerson : storesPerson;
  const env = {
    ...cleanEnvironment,
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: committer.name,
    GIT_COMMITTER_EMAIL: committer.email,
    GIT_COMMITTER_DATE: date,
  };
  const options = [
    '-c',
    'commit.gpgsign=false',
    ...(form.encodingHeader ? ['-c', 'i18n.commitEncoding=ISO-8859-1'] : []),
  ];
  const parentArgs = parents.flatMap((parent) => ['-p', parent]);
  return gitIn(repository, [...options, 'commit-tree', tree, ...parentArgs], form.message, env);
}

/** The message of a hand commit: the listed store's, else that of its first record's kind. */
function messageOf(ref: string, contractRef: string, records: readonly string[]): string {
  const kind =
    listed(contractRef).find(([name]) => name === ref)?.[1] ??
    (records[0] === undefined ? 'verdict' : specOf(records[0]).kind);
  return kind === 'acceptance' ? 'temrax acceptance\n' : messages[kind];
}

async function writeRecord(
  repository: GateRepository,
  config: EffectiveConfig,
  ref: string,
  contractRef: string,
  label: string,
): Promise<void> {
  const spec = specOf(label);
  if (ref === contractRef) {
    assert.equal(spec.kind, 'contract-head');
    const digest = await storeContract({ ...repository.git, ref }, contractOf(label), approvers);
    assert.equal(digest, contractDigestOf(label), 'a contract head is named by its digest');
    return;
  }
  const record = governanceRecordOf(label);
  if (ref === refs.verdicts && spec.kind === 'verdict') {
    await gitGovernanceStore(repository.git, 'verdict').add(record as Verdict);
  } else if (ref === refs.results && spec.kind === 'role-result') {
    await gitGovernanceStore(repository.git, 'role-result').add(record as RoleResult);
  } else if (ref === refs.acceptances && spec.kind === 'acceptance') {
    await gitGovernanceStore(repository.git, 'acceptance').add(record as Acceptance);
  } else if (ref === refs.choices && spec.kind === 'contract-choice') {
    const choice = record as ContractChoice;
    const answer = await writeContractChoice(repository.git, config, {
      repository: choice.repository,
      pullRequest: choice.pullRequest,
      head: choice.head,
      contract: choice.contract,
    });
    assert.equal(answer.status, 'written', JSON.stringify(answer));
  } else {
    throw new Error(`no writer for ${label} at ${ref}`);
  }
}

async function realize(
  repository: GateRepository,
  state: State,
  config: EffectiveConfig,
): Promise<Map<string, string>> {
  const contractRef = state.contractRef ?? refs.contracts;
  // Contracts first: a choice's writer needs its contract stored.
  const order = Object.keys(state.stores).sort(
    (a, b) => Number(b === contractRef) - Number(a === contractRef),
  );
  for (const ref of order) {
    const store = state.stores[ref]!;
    if (store.blobRef) {
      const blob = gitIn(repository, ['hash-object', '-w', '--stdin'], 'not a commit\n');
      gitIn(repository, ['update-ref', ref, blob]);
      continue;
    }
    let parent: string | null = null;
    let held: readonly string[] = [];
    for (const commit of store.chain) {
      if (commit.by === 'writer') {
        const added = commit.records.filter((label) => !held.includes(label));
        const kept = held.every((label) => commit.records.includes(label));
        assert.ok(added.length === 1 && kept, 'a writer commit adds exactly one record');
        await writeRecord(repository, config, ref, contractRef, added[0]!);
      } else {
        const message = commit.message ?? messageOf(ref, contractRef, commit.records);
        const parents = parent === null ? [] : [parent];
        if (commit.merge) {
          const tree = treeOf(repository, held, false);
          parents.push(commitByHand(repository, tree, [], { message }));
        }
        const tree = treeOf(repository, commit.records, commit.strayEntry ?? false);
        const id = commitByHand(repository, tree, parents, {
          message,
          ...(commit.identity === undefined ? {} : { identity: commit.identity }),
          ...(commit.encodingHeader === undefined ? {} : { encodingHeader: commit.encodingHeader }),
        });
        gitIn(repository, ['update-ref', ref, id]);
      }
      parent = tipOf(repository, ref);
      held = commit.records;
    }
  }
  state.setup?.(repository);
  return new Map(order.map((ref) => [ref, tipOf(repository, ref)]));
}

function projection(answer: PublishedAnswer): unknown {
  return answer.status === 'checked'
    ? {
        status: answer.status,
        tips: answer.tips,
        counts: answer.counts,
        unauthorizedContracts: answer.unauthorizedContracts ?? new Map(),
      }
    : { status: answer.status, code: answer.reason.code, ref: answer.reason.ref };
}

function comparable(expected: Expected): unknown {
  return expected.status === 'checked'
    ? expected
    : { status: expected.status, code: expected.code, ref: expected.ref };
}

export function configWith(
  contractRef?: string,
  accounts: readonly string[] = approvers,
): EffectiveConfig {
  return contractRef === undefined
    ? configOf({ approvers: accounts })
    : configOf({ approvers: accounts, extra: { evidence: { git: { contractRef } } } });
}

// ---------------------------------------------------------------------------------------------
// The matrix: each state holds one fault or none; every fault has a twin that passes.

export const written = (...labels: readonly string[]): CommitSpec[] =>
  labels.map((_, index) => ({ records: labels.slice(0, index + 1), by: 'writer' }));
export const hand = (
  records: readonly string[],
  form: Omit<CommitSpec, 'records'> = {},
): CommitSpec => ({
  records,
  ...form,
});
export const store = (...chain: readonly CommitSpec[]): StoreSpec => ({ chain });

export async function checkState(
  context: TestContext,
  state: State,
  fixture?: GateRepository,
): Promise<void> {
  const repository = fixture ? copyRepository(context, fixture) : gateRepository(context);
  const tips = await realize(repository, state, configWith(state.contractRef));
  const before = gitIn(repository, ['for-each-ref']);
  for (const accounts of state.laterApprovers ? [approvers, state.laterApprovers] : [approvers]) {
    const expected = oracle(state, tips, accounts);
    const config = configWith(state.contractRef, accounts);
    const answer = await checkPublishedRecords(repository.git, config, subject.repository);
    assert.equal(gitIn(repository, ['for-each-ref']), before, 'the check writes nothing');
    compareProjection(answer, expected);
  }
}

function compareProjection(answer: PublishedAnswer, expected: Expected): void {
  assert.deepEqual(projection(answer), comparable(expected));
  // The refusal detail is compared field by field: the store's reason, the digest and the
  // reader's code, each exactly (`null` where the note names none).
  if (
    expected.status === 'refused' &&
    answer.status === 'refused' &&
    expected.mentions.length > 0
  ) {
    const [reason, digest = null, refusal = null] = expected.mentions;
    assert.deepEqual(answer.reason.detail, { reason, digest, refusal });
  }
}
