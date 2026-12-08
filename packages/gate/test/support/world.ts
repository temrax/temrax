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
import type { DeclaredAuthor, RoleResult, Verdict } from '@temrax/schema/governance';
import { parseVerifyRecord } from '@temrax/schema/verify';
import type { ContractHead, ContractHeadV1, ContractHeadV2, Surface } from '@temrax/schema/verify';
import type {
  ContractInput,
  JudgementInput,
  ReadProfileStanding,
  Received,
  Subject,
  VerifyInput,
} from '../../src/index.ts';

export const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');
const objectId = (seed: string) => digestOf(seed).slice(0, 40);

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
  readonly version?: 4 | 5;
  readonly familyMode?: 'cross-family' | 'single-family';
  readonly acceptNonStrict?: boolean;
  readonly assignments?: Readonly<Record<string, readonly ProfileId[]>>;
  readonly policies?: Readonly<Record<string, string>>;
  readonly required?: readonly { role: string; paths: 'repository' | readonly string[] }[];
  readonly second?: { role: string; tags: readonly string[] };
}

/** The standard roles: a first review, a second review on risk tags, and a QA path class. */
export const standard = {
  assignments: { review: ['sol', 'fable'], 'second-review': ['sol', 'astra'], qa: ['opus'] },
  policies: { review: 'other-family', 'second-review': 'other-model', qa: 'any' },
  required: [
    { role: 'qa', paths: ['tests/'] },
    { role: 'review', paths: 'repository' },
  ],
  second: { role: 'second-review', tags: ['security'] },
} satisfies ConfigOptions;

/** A configuration of the base through the real resolver, without a per-run override. */
export function configOf(options: ConfigOptions = {}): EffectiveConfig {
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
    ...(version === 5
      ? {
          review: {
            familyPolicy: Object.entries(merged.policies).map(([role, policy]) => ({
              role,
              policy,
            })),
            required: merged.required,
            second: merged.second,
            ...(merged.familyMode ? { familyMode: merged.familyMode } : {}),
            ...(merged.acceptNonStrict === undefined
              ? {}
              : { acceptNonStrict: merged.acceptNonStrict }),
          },
        }
      : {}),
  };
  return resolveConfig({ project: JSON.stringify(project) });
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
}

function reviewParts(options: ReviewOptions) {
  const used = profiles[options.used ?? 'sol'];
  return {
    schemaVersion: 1 as const,
    binding: {
      repository: options.repository ?? subject.repository,
      pullRequest: options.pullRequest ?? subject.pullRequest,
      base: subject.base,
      head: subject.head,
      view: { sha256: digestOf('view'), paths: ['src/a.ts', 'src/b.ts', 'tests/e2e.ts'] },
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
  answers: { validity?: Validity; standing?: ReadProfileStanding } = {},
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

/** A delivery that meets everything of the standard configuration: the all-valid twin. */
export function deliveryOf(fields: Partial<JudgementInput> = {}): JudgementInput {
  return {
    subject,
    changed: ['src/a.ts', 'src/b.ts'],
    contract: contractInput(),
    verify: greenVerify,
    verdicts: [firstReview, secondReview],
    results: [],
    ...fields,
  };
}
