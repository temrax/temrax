// The inputs of the gate tests: version-5 configurations through the real resolver, contract heads
// and governance records built as plain data and read back through their exact readers, so every
// record a test passes is one its schema admits.
import { createHash } from 'node:crypto';
import { resolveConfig } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import {
  canonicalGovernanceText,
  governanceRecordDigest,
  parseGovernanceRecord,
} from '@temrax/schema/governance';
import type { Validity } from '@temrax/review';
import type { Acceptance, DeclaredAuthor, RoleResult, Verdict } from '@temrax/schema/governance';
import { parseVerifyRecord } from '@temrax/schema/verify';
import type { ContractHead, ContractHeadV1, ContractHeadV2, Surface } from '@temrax/schema/verify';
import type {
  ContractInput,
  GateValidity,
  JudgementInput,
  Landing,
  ReadProfileStanding,
  Received,
  ReceivedAcceptance,
  Subject,
  VerifyInput,
} from '../../src/index.ts';

export const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');
const objectId = (seed: string) => digestOf(seed).slice(0, 40);

/** The tree of the subject's head. */
export const headTree = objectId('head tree');

export const subject: Subject = {
  repository: 'temrax/demo',
  pullRequest: 7,
  base: objectId('base'),
  head: objectId('head'),
  tree: objectId('merge tree'),
};

export const profiles = {
  sol: { id: 'sol', provider: 'openai', family: 'gpt', model: 'gpt-6.1-sol', effort: 'xhigh' },
  astra: { id: 'astra', provider: 'openai', family: 'gpt', model: 'gpt-6.2-astra', effort: 'high' },
  opus: {
    id: 'opus',
    provider: 'anthropic',
    family: 'claude',
    model: 'claude-opus-5-5',
    effort: 'high',
  },
  fable: {
    id: 'fable',
    provider: 'anthropic',
    family: 'claude',
    model: 'claude-fable-5-2',
    effort: 'high',
  },
} as const;
export type ProfileId = keyof typeof profiles;

export const claudeAuthor: DeclaredAuthor = {
  kind: 'author',
  family: 'claude',
  model: 'claude-opus-5-5',
};

export interface ConfigOptions {
  readonly version?: 4 | 5 | 6 | 7 | 8 | 9 | 10;
  readonly familyMode?: 'cross-family' | 'single-family';
  readonly acceptNonStrict?: boolean;
  readonly assignments?: Readonly<Record<string, readonly ProfileId[]>>;
  readonly policies?: Readonly<Record<string, string>>;
  readonly required?: readonly { role: string; paths: 'repository' | readonly string[] }[];
  readonly second?: { role: string; tags: readonly string[] };
  readonly approvers?: readonly string[];
  readonly gateEffect?: 'observing' | 'required';
  /** The reviewers for single authors, from version 10 on. */
  readonly writtenBy?: readonly object[];
  /** Further sections of a version-5 project layer, such as `evidence`. */
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** The standard roles: a first review, a second review on risk tags, and a QA path class without a review policy. */
export const standard = {
  assignments: { review: ['sol', 'fable'], 'second-review': ['sol', 'astra'], qa: ['opus'] },
  policies: { review: 'other-family', 'second-review': 'other-model' },
  required: [
    { role: 'qa', paths: ['tests/'] },
    { role: 'review', paths: 'repository' },
  ],
  second: { role: 'second-review', tags: ['security'] },
} satisfies ConfigOptions;

/** The text of a project configuration layer. */
export function projectText(options: ConfigOptions = {}): string {
  const merged = { ...standard, ...options };
  const version = merged.version ?? 5;
  const project = {
    schemaVersion: version,
    router: {
      assignments: Object.entries(merged.assignments).map(([role, list]) => ({
        role,
        profiles: list,
      })),
    },
    models: Object.values(profiles),
    ...(version >= 5
      ? {
          review: {
            familyPolicy: Object.entries(merged.policies).map(([role, policy]) => ({
              role,
              policy,
            })),
            required: merged.required,
            second: merged.second,
            ...(merged.familyMode ? { familyMode: merged.familyMode } : {}),
            ...(merged.writtenBy ? { writtenBy: merged.writtenBy } : {}),
            ...(merged.acceptNonStrict === undefined
              ? {}
              : { acceptNonStrict: merged.acceptNonStrict }),
          },
          mergeGovernance: {
            approvers: merged.approvers ?? ['Owner-One'],
            gate: { effectLevel: merged.gateEffect ?? 'observing' },
          },
          ...merged.extra,
        }
      : {}),
  };
  return JSON.stringify(project, null, 2) + '\n';
}

/** A configuration of the base through the real resolver, without a per-run override. */
export function configOf(options: ConfigOptions = {}): EffectiveConfig {
  return resolveConfig({ project: projectText(options) });
}

export interface ContractOptions {
  readonly risks?: readonly string[];
  readonly surfaces?: readonly Surface[];
}

export const screens: Surface = {
  id: 'screens',
  mode: 'owner',
  paths: ['ui/'],
  baseline: ['baselines/ui/'],
  criterion: null,
};
export const charts: Surface = {
  id: 'charts',
  mode: 'regression',
  paths: ['charts/', 'src/chart.ts'],
  baseline: ['baselines/charts/'],
  criterion: 'charts-match',
};

/** A version-2 contract head, read back through its exact reader. */
export function contractHead(options: ContractOptions = {}): ContractHeadV2 {
  const head: ContractHeadV2 = {
    schemaVersion: 2,
    kind: 'contract-head',
    package: 'demo',
    scope: 'repository',
    risks: [...(options.risks ?? ['security'])],
    criteria: [{ id: 'charts-match', tests: ['test/charts.test.ts'] }],
    protective: false,
    surfaces: [...(options.surfaces ?? [charts, screens])],
    revision: 1,
    previous: null,
    authorizer: { role: 'architect', profile: null },
  };
  return parseVerifyRecord(JSON.stringify(head), 'contract-head') as ContractHeadV2;
}

export const versionOneHead: ContractHeadV1 = parseVerifyRecord(
  JSON.stringify({
    schemaVersion: 1,
    kind: 'contract-head',
    package: 'demo',
    scope: 'repository',
    risks: ['security'],
    criteria: [],
    protective: false,
  }),
  'contract-head',
) as ContractHeadV1;

export const contractDigest = digestOf('contract head');

export function contractInput(
  head: ContractHead | null = contractHead(),
  authorized = true,
): ContractInput {
  return { digest: contractDigest, head, authorized };
}

export const greenDigest = digestOf('green record');
export const greenVerify: VerifyInput = {
  digest: greenDigest,
  mode: 'required',
  contract: contractDigest,
  recheck: { outcome: 'holds' },
};

export interface ReviewOptions {
  readonly role?: string;
  readonly round?: number;
  readonly used?: ProfileId;
  readonly pullRequest?: number;
  readonly repository?: string;
  readonly authors?: readonly DeclaredAuthor[];
  readonly omissions?: readonly { item: string; reason: 'excluded' | 'redacted' | 'unreadable' }[];
  readonly readProfile?: 'strict' | 'non-strict';
  /** Varies the record's content, and so its digest, without changing what the gate reads. */
  readonly job?: string;
  /** The reviewed pair, the subject's unless given. */
  readonly base?: string;
  readonly head?: string;
  readonly view?: { readonly sha256: string; readonly paths: readonly string[] };
}

/** The router's view every review record of these tests is bound to. */
export const reviewView = {
  sha256: digestOf('view'),
  paths: ['src/a.ts', 'src/b.ts', 'tests/e2e.ts', 'ui/screen.ts'],
} as const;

function reviewParts(options: ReviewOptions) {
  const used = profiles[options.used ?? 'sol'];
  return {
    schemaVersion: 1 as const,
    binding: {
      repository: options.repository ?? subject.repository,
      pullRequest: options.pullRequest ?? subject.pullRequest,
      base: options.base ?? subject.base,
      head: options.head ?? subject.head,
      view: options.view ?? reviewView,
      diff: digestOf('diff'),
      request: digestOf('request'),
      attachments: [],
      omissions: [...(options.omissions ?? [])],
      authors: [...(options.authors ?? [claudeAuthor])],
      assignment: { role: options.role ?? 'review', round: options.round ?? 1 },
    },
    profile: { requested: used.id, used: { ...used }, switches: [] },
    job: { id: options.job ?? 'job-1', result: digestOf('result') },
    readProfile: options.readProfile ?? ('strict' as const),
    team: null,
  };
}

export interface VerdictOptions extends ReviewOptions {
  readonly line?: 'VERDICT: APPROVE' | 'VERDICT: REQUEST_CHANGES';
  readonly familyMode?: 'cross-family' | 'single-family';
}

/** A verdict record, read back through `parseGovernanceRecord`. */
export function verdict(options: VerdictOptions = {}): Verdict {
  const record: Verdict = {
    kind: 'verdict',
    ...reviewParts(options),
    familyMode: options.familyMode ?? 'cross-family',
    verdictLine: options.line ?? 'VERDICT: APPROVE',
    findings: { blocker: 0, major: 0, minor: 0 },
  };
  return parseGovernanceRecord(canonicalGovernanceText(record), 'verdict');
}

export interface ResultOptions extends ReviewOptions {
  readonly state?: 'finished' | 'owner_needed' | 'blocked';
  readonly operation?: 'qa' | 'role';
}

/** A role result record, read back through `parseGovernanceRecord`. */
export function roleResult(options: ResultOptions = {}): RoleResult {
  const record: RoleResult = {
    kind: 'role-result',
    ...reviewParts({ role: 'qa', used: 'opus', ...options }),
    operation: options.operation ?? 'qa',
    state: options.state ?? 'finished',
  };
  return parseGovernanceRecord(canonicalGovernanceText(record), 'role-result');
}

export const effective: Validity = { status: 'effective' };
/** A head change after the review: the same role reviews the changed path again. */
export const stale: Validity = {
  status: 'stale',
  reasons: [{ code: 'head_changed', paths: ['src/a.ts'] }],
  delta: { role: 'review', paths: ['src/a.ts'] },
};
export const strict: ReadProfileStanding = { counts: true, disclosure: null };
export const unaccepted: ReadProfileStanding = { counts: false, reason: 'non_strict_unaccepted' };

/** A received record with its digest and the composition's answers. */
export function received<R extends Verdict | RoleResult>(
  record: R,
  answers: { validity?: GateValidity; standing?: ReadProfileStanding } = {},
): Received<R> {
  return {
    digest: governanceRecordDigest(record),
    record,
    validity: answers.validity ?? effective,
    standing: answers.standing ?? strict,
  };
}

/** The first review by sol and the second review by astra, both approving. */
export const firstReview = received(verdict());
export const secondReview = received(verdict({ role: 'second-review', used: 'astra' }));

/** Synthetic verdicts whose bound views include every path a separate judgement case changes. */
export function reviewsFor(changed: readonly string[]) {
  const paths = [...new Set([...reviewView.paths, ...changed])].sort();
  const view = { ...reviewView, paths };
  return [
    received(verdict({ view })),
    received(verdict({ role: 'second-review', used: 'astra', view })),
  ];
}

/** A delivery that meets everything of the standard configuration: the all-valid twin. */
export function deliveryOf(fields: Partial<JudgementInput> = {}): JudgementInput {
  return {
    subject,
    changed: ['src/a.ts', 'src/b.ts'],
    contract: contractInput(),
    verify: greenVerify,
    verdicts: [firstReview, secondReview],
    results: [],
    acceptances: [],
    landing: landingOf(),
    ...fields,
  };
}

/** The images of the standard surfaces at the merge commit. */
export const images = { charts: digestOf('charts image'), screens: digestOf('screens image') };

/** What lands: the head's tree and the surfaces' images, the standard ones unless replaced. */
export function landingOf(replaced: Partial<Record<keyof typeof images, string>> = {}): Landing {
  return {
    headTree,
    images: [
      { id: 'charts', image: replaced.charts ?? images.charts },
      { id: 'screens', image: replaced.screens ?? images.screens },
    ],
  };
}

export interface AcceptanceOptions {
  readonly account?: string;
  readonly repository?: string;
  readonly head?: string;
  readonly tree?: string;
  readonly contract?: string;
  readonly surfaces?: readonly { id: string; image: string }[];
  readonly acceptedAt?: string;
}

/** An acceptance of the delivery's state, read back through `parseGovernanceRecord`. */
export function acceptance(options: AcceptanceOptions = {}): Acceptance {
  const record: Acceptance = {
    schemaVersion: 1,
    kind: 'acceptance',
    approver: { account: options.account ?? 'Owner-One' },
    repository: options.repository ?? subject.repository,
    accepted: {
      head: options.head ?? subject.head,
      tree: options.tree ?? headTree,
      surfaces: [...(options.surfaces ?? [{ id: 'screens', image: images.screens }])],
    },
    contract: options.contract ?? contractDigest,
    acceptedAt: options.acceptedAt ?? '2026-12-08T10:00:00Z',
    provenance: 'interactive-text-rule',
  };
  return parseGovernanceRecord(canonicalGovernanceText(record), 'acceptance');
}

/** A received acceptance with its digest. */
export function accepted(options: AcceptanceOptions = {}): ReceivedAcceptance {
  const record = acceptance(options);
  return { digest: governanceRecordDigest(record), record };
}
