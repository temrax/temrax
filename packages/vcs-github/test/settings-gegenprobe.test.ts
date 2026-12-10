// Counter-test of `judgeQueueSettings`, the check that the GitHub settings keep the target branch
// behind the merge queue and require the gate's workflow. The oracle below was written
// independently, from the rule text of the check alone, not from its implementation or its own
// tests. Seeded readable settings, seeded malformed answers, named cases with their well-formed
// twins and the configured settings are judged by both, and the whole reports are compared.
// Pure: no file system, no process, no network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GATE_WORKFLOW, judgeQueueSettings, type QueueSettingsAnswers } from '../src/index.ts';

// ---------------------------------------------------------------------------------------------
// The oracle, from the rule text.

type DirectRule = 'pull_request' | 'non_fast_forward' | 'deletion';
type Binding = 'other_repository' | 'other_ref' | 'commit_malformed';
type Finding =
  | { readonly code: 'settings_unreadable'; readonly read: 'repository' | 'rules' }
  | { readonly code: 'settings_unreadable'; readonly read: 'ruleset'; readonly ruleset: number }
  | { readonly code: 'queue_missing' }
  | { readonly code: 'direct_path'; readonly rule: DirectRule }
  | { readonly code: 'bypass' | 'bypass_unreadable'; readonly ruleset: number }
  | { readonly code: 'required_workflow_exempt'; readonly ruleset: number }
  | {
      readonly code: 'required_workflow_unbound';
      readonly binding: Binding;
      readonly ruleset: number;
    }
  | { readonly code: 'required_workflow_missing'; readonly path: string }
  | { readonly code: 'check_unbound'; readonly context: string };
interface Workflow {
  readonly path: string;
  readonly ref: string;
  readonly pin: 'branch' | 'commit';
  readonly ruleset: number;
}
interface Check {
  readonly context: string;
  readonly app: number | null;
}
interface Note {
  readonly code: 'candidate_satisfiable';
  readonly context: string;
}
interface Expected {
  readonly repository: string;
  readonly target: string;
  readonly problems: readonly Finding[];
  readonly workflows: readonly Workflow[];
  readonly checks: readonly Check[];
  readonly notes: readonly Note[];
  readonly rulesets: readonly number[];
}
const REPORT_KEYS = [
  'repository',
  'target',
  'problems',
  'workflows',
  'checks',
  'notes',
  'rulesets',
];

// The gate's workflow, the default of the check's workflow argument.
const GATE = '.github/workflows/queue-gate.yml';
const OTHER_WORKFLOW = '.github/workflows/ci.yml';
const ACTIONS_APP = 15368;
const RULES_LIMIT = 100;
const DIRECT_RULES: readonly DirectRule[] = ['pull_request', 'non_fast_forward', 'deletion'];
// Rule types whose parameters must be an object, and rule types that must have no parameters.
const OBJECT_PARAMETER_TYPES = [
  'merge_queue',
  'pull_request',
  'required_status_checks',
  'workflows',
];
const NO_PARAMETER_TYPES = ['non_fast_forward', 'deletion'];
const HEX_DIGITS = '0123456789abcdef';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isPrintableAscii(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 255) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function isCommit(value: unknown): boolean {
  if (typeof value !== 'string' || value.length !== 40) return false;
  for (const char of value) if (!HEX_DIGITS.includes(char)) return false;
  return true;
}

interface ReadWorkflow {
  readonly repositoryId: number;
  readonly path: string;
  readonly ref: string;
  readonly sha: unknown;
}

function expectedReport(
  answers: QueueSettingsAnswers,
  repository: string,
  target: string,
  workflow: string,
): Expected {
  const unreadable = (finding: Finding): Expected => ({
    repository,
    target,
    problems: [finding],
    workflows: [],
    checks: [],
    notes: [],
    rulesets: [],
  });
  const rulesUnreadable = unreadable({ code: 'settings_unreadable', read: 'rules' });

  const repositoryAnswer = answers.repository;
  if (!isObject(repositoryAnswer))
    return unreadable({ code: 'settings_unreadable', read: 'repository' });
  const ownId = repositoryAnswer['id'];
  if (!isPositiveSafeInteger(ownId))
    return unreadable({ code: 'settings_unreadable', read: 'repository' });

  // First pass over the rules: the shape of every rule, before any ruleset answer is read.
  const rulesAnswer: unknown = answers.rules;
  if (!Array.isArray(rulesAnswer) || rulesAnswer.length >= RULES_LIMIT) return rulesUnreadable;
  const rules: { type: string; ruleset: number; parameters: unknown }[] = [];
  for (const entry of rulesAnswer as unknown[]) {
    if (!isObject(entry)) return rulesUnreadable;
    const type = entry['type'];
    const ruleset = entry['ruleset_id'];
    if (typeof type !== 'string' || !isPositiveInteger(ruleset)) return rulesUnreadable;
    const parameters = entry['parameters'];
    if (OBJECT_PARAMETER_TYPES.includes(type) && !isObject(parameters)) return rulesUnreadable;
    if (NO_PARAMETER_TYPES.includes(type) && Object.hasOwn(entry, 'parameters'))
      return rulesUnreadable;
    rules.push({ type, ruleset, parameters });
  }

  const mentioned: number[] = [];
  for (const rule of rules) if (!mentioned.includes(rule.ruleset)) mentioned.push(rule.ruleset);
  const rulesetAnswers = new Map<number, Record<string, unknown>>();
  for (const id of mentioned) {
    const answer = answers.rulesets.get(id);
    if (!isObject(answer) || answer['id'] !== id)
      return unreadable({ code: 'settings_unreadable', read: 'ruleset', ruleset: id });
    rulesetAnswers.set(id, answer);
  }

  const workflowRules: { ruleset: number; exempt: boolean; entries: ReadWorkflow[] }[] = [];
  const checks: Check[] = [];
  for (const rule of rules) {
    const parameters = isObject(rule.parameters) ? rule.parameters : {};
    if (rule.type === 'workflows') {
      const exempt = parameters['do_not_enforce_on_create'];
      if (typeof exempt !== 'boolean') return rulesUnreadable;
      const listed = parameters['workflows'];
      if (!Array.isArray(listed) || listed.length === 0) return rulesUnreadable;
      const entries: ReadWorkflow[] = [];
      for (const entry of listed as unknown[]) {
        if (!isObject(entry)) return rulesUnreadable;
        const repositoryId = entry['repository_id'];
        const path = entry['path'];
        const ref = entry['ref'];
        // A repository ID is a positive integer; any other value is unreadable.
        if (!isPositiveInteger(repositoryId)) return rulesUnreadable;
        if (typeof path !== 'string' || typeof ref !== 'string') return rulesUnreadable;
        entries.push({ repositoryId, path, ref, sha: entry['sha'] });
      }
      workflowRules.push({ ruleset: rule.ruleset, exempt, entries });
    } else if (rule.type === 'required_status_checks') {
      const listed = parameters['required_status_checks'];
      if (!Array.isArray(listed)) return rulesUnreadable;
      for (const entry of listed as unknown[]) {
        if (!isObject(entry)) return rulesUnreadable;
        const context = entry['context'];
        if (!isPrintableAscii(context)) return rulesUnreadable;
        const app = entry['integration_id'];
        if (app === undefined || app === null) checks.push({ context, app: null });
        else if (isPositiveInteger(app)) checks.push({ context, app });
        else return rulesUnreadable;
      }
    }
  }

  const problems: Finding[] = [];
  const has = (type: string): boolean => rules.some((rule) => rule.type === type);
  if (!has('merge_queue')) problems.push({ code: 'queue_missing' });
  for (const rule of DIRECT_RULES) if (!has(rule)) problems.push({ code: 'direct_path', rule });
  for (const id of mentioned) {
    const answer = rulesetAnswers.get(id) ?? {};
    const actors = answer['bypass_actors'];
    const reader = answer['current_user_can_bypass'];
    if (!Array.isArray(actors) || typeof reader !== 'string')
      problems.push({ code: 'bypass_unreadable', ruleset: id });
    else if (actors.length > 0 || reader !== 'never')
      problems.push({ code: 'bypass', ruleset: id });
  }
  const workflows: Workflow[] = [];
  for (const rule of workflowRules) {
    if (rule.exempt) problems.push({ code: 'required_workflow_exempt', ruleset: rule.ruleset });
    for (const entry of rule.entries) {
      let binding: Binding | null = null;
      if (entry.repositoryId !== ownId) binding = 'other_repository';
      else if (entry.ref !== `refs/heads/${target}`) binding = 'other_ref';
      else if (entry.sha !== undefined && entry.sha !== null && !isCommit(entry.sha))
        binding = 'commit_malformed';
      if (binding !== null)
        problems.push({ code: 'required_workflow_unbound', binding, ruleset: rule.ruleset });
      else
        workflows.push({
          path: entry.path,
          ref: entry.ref,
          pin: entry.sha === undefined || entry.sha === null ? 'branch' : 'commit',
          ruleset: rule.ruleset,
        });
    }
  }
  if (!workflows.some((listed) => listed.path === workflow))
    problems.push({ code: 'required_workflow_missing', path: workflow });
  const notes: Note[] = [];
  for (const check of checks) {
    if (check.app === null) problems.push({ code: 'check_unbound', context: check.context });
    if (check.app === ACTIONS_APP)
      notes.push({ code: 'candidate_satisfiable', context: check.context });
  }
  return { repository, target, problems, workflows, checks, notes, rulesets: mentioned };
}

// ---------------------------------------------------------------------------------------------
// The seeded generator of GitHub answers.

interface Dice {
  below(count: number): number;
  chance(probability: number): boolean;
  pick<T>(items: readonly T[]): T;
}

function dice(seed: number): Dice {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const below = (count: number): number => Math.floor(next() * count);
  return {
    below,
    chance: (probability) => next() < probability,
    pick: <T>(items: readonly T[]): T => {
      const index = below(items.length);
      if (index >= items.length) throw new Error('pick from an empty list');
      return items[index] as T;
    },
  };
}

function shuffle<T>(d: Dice, items: T[]): void {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const other = d.below(index + 1);
    const first = items[index] as T;
    items[index] = items[other] as T;
    items[other] = first;
  }
}

function insertAnywhere(d: Dice, items: unknown[], item: unknown): void {
  items.splice(d.below(items.length + 1), 0, item);
}

// A marker for a field the answer leaves out.
const ABSENT = Symbol('absent');

function put(record: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== ABSENT) record[key] = value;
}

const REPOSITORY = 'example/project';
const TARGETS = ['main', 'trunk', 'release/2'];
const KNOWN_TYPES = [
  'merge_queue',
  'pull_request',
  'non_fast_forward',
  'deletion',
  'workflows',
  'required_status_checks',
] as const;
const OTHER_TYPES = [
  'update',
  'creation',
  'required_linear_history',
  'required_signatures',
  'code_scanning',
  'merge-queue',
  'Merge_Queue',
  'pull_requests',
];
const WORKFLOW_PATHS = [GATE, GATE, OTHER_WORKFLOW, 'workflows/other.yaml', ''];
// The workflow argument; undefined calls the check without it.
const WORKFLOW_ARGUMENTS = [undefined, undefined, GATE, OTHER_WORKFLOW, 'workflows/other.yaml'];
const CONTEXTS = ['ci-gate', 'CI / test (ubuntu-latest)', 'build', 'a', '~', ' '];
const TAB = String.fromCharCode(9);
const LINE_FEED = String.fromCharCode(10);
const DELETE = String.fromCharCode(127);
const E_ACUTE = String.fromCharCode(233);

function hexText(d: Dice, length: number): string {
  let text = '';
  for (let index = 0; index < length; index += 1) text += HEX_DIGITS.charAt(d.below(16));
  return text;
}

function commitText(d: Dice): string {
  return hexText(d, 40);
}

function upperCommitText(d: Dice): string {
  const upper = commitText(d).toUpperCase();
  // Upper case of an all-digit text is still a commit; make sure a letter is in it.
  return `A${upper.slice(1)}`;
}

function printableText(d: Dice, length: number): string {
  let text = '';
  for (let index = 0; index < length; index += 1) text += String.fromCharCode(0x20 + d.below(95));
  return text;
}

function contextText(d: Dice): string {
  if (d.chance(0.6)) return d.pick(CONTEXTS);
  if (d.chance(0.1)) return 'x'.repeat(255);
  return printableText(d, 1 + d.below(40));
}

function shaValue(d: Dice): unknown {
  const roll = d.below(10);
  if (roll < 4) return ABSENT;
  if (roll < 5) return null;
  if (roll < 8) return commitText(d);
  if (roll < 9) return upperCommitText(d);
  return d.pick([
    hexText(d, 7),
    hexText(d, 39),
    hexText(d, 41),
    `${hexText(d, 39)}g`,
    '',
    12345,
    false,
  ]);
}

function workflowEntry(d: Dice, repositoryId: number, target: string): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    repository_id: d.chance(0.85)
      ? repositoryId
      : d.pick([repositoryId + 1, repositoryId + 7919, 1 + d.below(1000)]),
    path: d.pick(WORKFLOW_PATHS),
    ref: d.chance(0.85)
      ? `refs/heads/${target}`
      : d.pick([
          `refs/heads/${target}/next`,
          target,
          `refs/tags/${target}`,
          'refs/heads/other',
          `refs/heads/${target.toUpperCase()}`,
          '',
          ` refs/heads/${target}`,
        ]),
  };
  put(entry, 'sha', shaValue(d));
  return entry;
}

function statusCheck(d: Dice): Record<string, unknown> {
  const entry: Record<string, unknown> = { context: contextText(d) };
  const roll = d.below(10);
  if (roll < 6)
    entry['integration_id'] = d.pick([ACTIONS_APP, ACTIONS_APP, 1, 1 + d.below(2_000_000)]);
  else if (roll < 8) entry['integration_id'] = null;
  return entry;
}

// Parameters of a rule type the check does not look into: any value, or none.
function looseParameters(d: Dice): unknown {
  return d.pick([
    ABSENT,
    ABSENT,
    {},
    { merge_method: 'SQUASH', max_entries_to_build: 5, grouping_strategy: 'ALLGREEN' },
    { required_approving_review_count: 1 },
    null,
    'parameters',
    [],
  ]);
}

// Parameters of a merge queue or pull request rule: an object with any fields.
function objectParameters(d: Dice): Record<string, unknown> {
  return d.pick<Record<string, unknown>>([
    {},
    { merge_method: 'SQUASH', max_entries_to_build: 5, grouping_strategy: 'ALLGREEN' },
    { required_approving_review_count: 1, dismiss_stale_reviews_on_push: false },
  ]);
}

function ruleBase(d: Dice, type: string, ruleset: number): Record<string, unknown> {
  return {
    type,
    ruleset_source_type: d.pick(['Repository', 'Organization']),
    ruleset_source: REPOSITORY,
    ruleset_id: ruleset,
  };
}

function knownRule(
  d: Dice,
  type: string,
  ruleset: number,
  repositoryId: number,
  target: string,
): Record<string, unknown> {
  const rule = ruleBase(d, type, ruleset);
  if (type === 'workflows') {
    const count = 1 + d.below(3);
    rule['parameters'] = {
      do_not_enforce_on_create: d.chance(0.2),
      workflows: Array.from({ length: count }, () => workflowEntry(d, repositoryId, target)),
    };
  } else if (type === 'required_status_checks') {
    const count = d.below(4);
    rule['parameters'] = {
      strict_required_status_checks_policy: d.chance(0.5),
      required_status_checks: Array.from({ length: count }, () => statusCheck(d)),
    };
  } else if (type === 'merge_queue' || type === 'pull_request')
    rule['parameters'] = objectParameters(d);
  // A non-fast-forward or deletion rule has no parameters key.
  return rule;
}

function otherRule(d: Dice, ruleset: number): Record<string, unknown> {
  const rule = ruleBase(d, d.pick(OTHER_TYPES), ruleset);
  put(rule, 'parameters', looseParameters(d));
  return rule;
}

function rulesetAnswer(d: Dice, id: number): Record<string, unknown> {
  const answer: Record<string, unknown> = {
    id,
    name: `ruleset ${id}`,
    target: 'branch',
    source_type: d.pick(['Repository', 'Organization']),
    source: REPOSITORY,
    enforcement: 'active',
  };
  if (d.chance(0.7)) {
    answer['bypass_actors'] = [];
    answer['current_user_can_bypass'] = 'never';
  } else {
    put(
      answer,
      'bypass_actors',
      d.pick([
        [],
        [],
        [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }],
        [
          { actor_id: 1, actor_type: 'OrganizationAdmin', bypass_mode: 'pull_request' },
          { actor_id: 2, actor_type: 'Integration', bypass_mode: 'always' },
        ],
        ABSENT,
        null,
        {},
        'none',
      ]),
    );
    put(
      answer,
      'current_user_can_bypass',
      d.pick([
        'never',
        'never',
        'always',
        'pull_requests_only',
        'exempt',
        '',
        'Never',
        ABSENT,
        null,
        0,
        false,
        ['never'],
      ]),
    );
  }
  answer['rules'] = [];
  return answer;
}

interface Draft {
  readonly target: string;
  readonly workflow: string | undefined;
  readonly repositoryId: number;
  readonly rulesetIds: readonly number[];
  repository: unknown;
  rulesAnswer: unknown;
  readonly rules: unknown[];
  readonly rulesets: Map<number, unknown>;
}

interface Setting {
  readonly answers: QueueSettingsAnswers;
  readonly repository: string;
  readonly target: string;
  // The workflow argument; undefined calls the check without it.
  readonly workflow: string | undefined;
}

function draftSetting(d: Dice): Draft {
  const target = d.pick(TARGETS);
  const workflow = d.pick(WORKFLOW_ARGUMENTS);
  const repositoryId = 1 + d.below(999_999_999);
  const rulesetIds: number[] = [];
  const rulesetCount = 2 + d.below(2);
  while (rulesetIds.length < rulesetCount) {
    const id = 1 + d.below(99_999);
    if (!rulesetIds.includes(id)) rulesetIds.push(id);
  }
  const rules: unknown[] = [];
  for (const type of KNOWN_TYPES) {
    if (!d.chance(0.85)) continue;
    const copies = d.chance(0.15) ? 2 : 1;
    for (let copy = 0; copy < copies; copy += 1)
      rules.push(knownRule(d, type, d.pick(rulesetIds), repositoryId, target));
  }
  const others = d.below(4);
  for (let index = 0; index < others; index += 1) rules.push(otherRule(d, d.pick(rulesetIds)));
  if (d.chance(0.03))
    while (rules.length < RULES_LIMIT - 1) rules.push(otherRule(d, d.pick(rulesetIds)));
  shuffle(d, rules);

  const order = [...rulesetIds];
  shuffle(d, order);
  const rulesets = new Map<number, unknown>();
  for (const id of order) rulesets.set(id, rulesetAnswer(d, id));
  if (d.chance(0.1)) {
    // An answer for a ruleset no rule mentions; the check does not read it.
    let extra = 100_000 + d.below(1000);
    while (rulesetIds.includes(extra)) extra += 1;
    rulesets.set(extra, d.pick([null, 'ruleset', { id: extra + 1 }, { id: extra }]));
  }
  const repository = {
    id: repositoryId,
    name: 'project',
    full_name: REPOSITORY,
    private: false,
    default_branch: target,
  };
  return {
    target,
    workflow,
    repositoryId,
    rulesetIds,
    repository,
    rulesAnswer: ABSENT,
    rules,
    rulesets,
  };
}

function settingOf(draft: Draft): Setting {
  return {
    answers: {
      repository: draft.repository,
      rules: draft.rulesAnswer === ABSENT ? draft.rules : draft.rulesAnswer,
      rulesets: draft.rulesets,
    },
    repository: REPOSITORY,
    target: draft.target,
    workflow: draft.workflow,
  };
}

function mentionedIds(rules: readonly unknown[]): number[] {
  const ids: number[] = [];
  for (const rule of rules) {
    const id = isObject(rule) ? rule['ruleset_id'] : undefined;
    if (isPositiveInteger(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

type Flavour =
  | 'repository'
  | 'rules_shape'
  | 'parameters_shape'
  | 'rules_length'
  | 'workflows_parameters'
  | 'workflows_exemption'
  | 'checks_parameters'
  | 'ruleset'
  | 'shape_before_ruleset';
const FLAVOURS: readonly Flavour[] = [
  'repository',
  'rules_shape',
  'parameters_shape',
  'rules_length',
  'workflows_parameters',
  'workflows_exemption',
  'checks_parameters',
  'ruleset',
  'shape_before_ruleset',
];
const READ_OF: Readonly<Record<Flavour, 'repository' | 'rules' | 'ruleset'>> = {
  repository: 'repository',
  rules_shape: 'rules',
  parameters_shape: 'rules',
  rules_length: 'rules',
  workflows_parameters: 'rules',
  workflows_exemption: 'rules',
  checks_parameters: 'rules',
  ruleset: 'ruleset',
  shape_before_ruleset: 'rules',
};

// A rule entry that is not an object with a string type and a positive integer ruleset ID.
function badRuleEntry(d: Dice, ruleset: number): unknown {
  return d.pick([
    null,
    5,
    'merge_queue',
    [],
    { ruleset_id: ruleset },
    { type: 7, ruleset_id: ruleset },
    { type: null, ruleset_id: ruleset },
    { type: 'merge_queue', parameters: {} },
    { type: 'merge_queue', ruleset_id: 0, parameters: {} },
    { type: 'update', ruleset_id: -ruleset },
    { type: 'update', ruleset_id: 1.5 },
    { type: 'update', ruleset_id: String(ruleset) },
    { type: 'update', ruleset_id: null },
  ]);
}

// A rule of a checked type whose parameters have the wrong shape.
function badParametersEntry(d: Dice, ruleset: number): Record<string, unknown> {
  const type = d.pick([...OBJECT_PARAMETER_TYPES, ...NO_PARAMETER_TYPES]);
  const rule = ruleBase(d, type, ruleset);
  if (NO_PARAMETER_TYPES.includes(type))
    rule['parameters'] = d.pick<unknown>([{}, { enabled: true }, null, [], 'parameters', false, 0]);
  else put(rule, 'parameters', d.pick<unknown>([ABSENT, null, [], 'parameters', 0, true]));
  return rule;
}

function badWorkflowParameters(d: Dice, draft: Draft): Record<string, unknown> {
  const good = workflowEntry(d, draft.repositoryId, draft.target);
  const own = draft.repositoryId;
  const path = GATE;
  const ref = `refs/heads/${draft.target}`;
  const badEntry = d.pick<unknown>([
    null,
    'workflow',
    [],
    {},
    { repository_id: String(own), path, ref },
    { repository_id: own + 0.5, path, ref },
    { repository_id: null, path, ref },
    { repository_id: 0, path, ref },
    { repository_id: -own, path, ref },
    { path, ref },
    { repository_id: own, ref },
    { repository_id: own, path: 3, ref },
    { repository_id: own, path },
    { repository_id: own, path, ref: null },
  ]);
  const entries = d.chance(0.5) ? [good, badEntry] : [badEntry, good];
  const parameters: Record<string, unknown> = { do_not_enforce_on_create: d.chance(0.5) };
  put(
    parameters,
    'workflows',
    d.pick<unknown>([ABSENT, null, 'queue-gate', [], {}, entries, entries, entries]),
  );
  return parameters;
}

function badExemptionParameters(d: Dice, draft: Draft): Record<string, unknown> {
  const count = 1 + d.below(2);
  const parameters: Record<string, unknown> = {
    workflows: Array.from({ length: count }, () =>
      workflowEntry(d, draft.repositoryId, draft.target),
    ),
  };
  put(
    parameters,
    'do_not_enforce_on_create',
    d.pick<unknown>([ABSENT, null, 'false', 'true', 0, 1, [], {}]),
  );
  return parameters;
}

function badCheckParameters(d: Dice): Record<string, unknown> {
  const good = statusCheck(d);
  const badEntry = d.pick<unknown>([
    null,
    'ci-gate',
    {},
    { integration_id: ACTIONS_APP },
    { context: '' },
    { context: 'x'.repeat(256) },
    { context: `a${TAB}b` },
    { context: `line${LINE_FEED}` },
    { context: `del${DELETE}` },
    { context: `caf${E_ACUTE}` },
    { context: 5 },
    { context: null },
    { context: 'ci-gate', integration_id: 0 },
    { context: 'ci-gate', integration_id: -ACTIONS_APP },
    { context: 'ci-gate', integration_id: 1.5 },
    { context: 'ci-gate', integration_id: String(ACTIONS_APP) },
    { context: 'ci-gate', integration_id: true },
    { context: 'ci-gate', integration_id: {} },
  ]);
  const entries = d.chance(0.5) ? [good, badEntry] : [badEntry, good];
  const parameters: Record<string, unknown> = {
    strict_required_status_checks_policy: d.chance(0.5),
  };
  put(
    parameters,
    'required_status_checks',
    d.pick<unknown>([ABSENT, null, 'ci-gate', {}, entries, entries, entries]),
  );
  return parameters;
}

function badRulesetAnswer(d: Dice, id: number): unknown {
  return d.pick<unknown>([
    ABSENT,
    null,
    'ruleset',
    [],
    {},
    { id: String(id) },
    { id: id + 1, bypass_actors: [], current_user_can_bypass: 'never' },
    { id: null },
    { name: `ruleset ${id}` },
  ]);
}

function spoilRuleset(d: Dice, draft: Draft, id: number): void {
  if (!mentionedIds(draft.rules).includes(id)) insertAnywhere(d, draft.rules, otherRule(d, id));
  const bad = badRulesetAnswer(d, id);
  if (bad === ABSENT) draft.rulesets.delete(id);
  else draft.rulesets.set(id, bad);
}

function malformedSetting(d: Dice, flavour: Flavour): { setting: Setting; victims: number[] } {
  const draft = draftSetting(d);
  const victims: number[] = [];
  switch (flavour) {
    case 'repository':
      draft.repository = d.pick<unknown>([
        null,
        REPOSITORY,
        42,
        [],
        {},
        { id: 0 },
        { id: -7 },
        { id: 1.5 },
        { id: '42' },
        { id: 2 ** 53 },
        { id: null },
        { id: true },
        { id: [42] },
        { full_name: REPOSITORY },
      ]);
      break;
    case 'rules_shape':
      if (d.chance(0.3))
        draft.rulesAnswer = d.pick<unknown>([null, {}, 'rules', 7, true, { rules: [] }]);
      else {
        const count = 1 + d.below(2);
        for (let index = 0; index < count; index += 1)
          insertAnywhere(d, draft.rules, badRuleEntry(d, d.pick(draft.rulesetIds)));
      }
      break;
    case 'parameters_shape':
      insertAnywhere(d, draft.rules, badParametersEntry(d, d.pick(draft.rulesetIds)));
      break;
    case 'rules_length': {
      const length = d.pick([RULES_LIMIT, RULES_LIMIT + 1, RULES_LIMIT + 50]);
      while (draft.rules.length < length)
        insertAnywhere(d, draft.rules, otherRule(d, d.pick(draft.rulesetIds)));
      break;
    }
    case 'workflows_parameters': {
      const rule = ruleBase(d, 'workflows', d.pick(draft.rulesetIds));
      rule['parameters'] = badWorkflowParameters(d, draft);
      insertAnywhere(d, draft.rules, rule);
      break;
    }
    case 'workflows_exemption': {
      const rule = ruleBase(d, 'workflows', d.pick(draft.rulesetIds));
      rule['parameters'] = badExemptionParameters(d, draft);
      insertAnywhere(d, draft.rules, rule);
      break;
    }
    case 'checks_parameters': {
      const rule = ruleBase(d, 'required_status_checks', d.pick(draft.rulesetIds));
      rule['parameters'] = badCheckParameters(d);
      insertAnywhere(d, draft.rules, rule);
      break;
    }
    case 'ruleset': {
      const count = 1 + d.below(2);
      for (const id of draft.rulesetIds.slice(0, count)) {
        victims.push(id);
        spoilRuleset(d, draft, id);
      }
      break;
    }
    case 'shape_before_ruleset': {
      // A shape fault and an unreadable ruleset answer: the shape is read first.
      const id = d.pick(draft.rulesetIds);
      spoilRuleset(d, draft, id);
      const bad = d.chance(0.5) ? badRuleEntry(d, id) : badParametersEntry(d, id);
      insertAnywhere(d, draft.rules, bad);
      break;
    }
  }
  return { setting: settingOf(draft), victims };
}

// ---------------------------------------------------------------------------------------------
// Comparison.

function oracleOf(setting: Setting): Expected {
  return expectedReport(
    setting.answers,
    setting.repository,
    setting.target,
    setting.workflow ?? GATE,
  );
}

function shown(setting: Setting): string {
  return JSON.stringify({
    target: setting.target,
    workflow: setting.workflow ?? '(default)',
    repository: setting.answers.repository,
    rules: setting.answers.rules,
    rulesets: [...setting.answers.rulesets],
  });
}

function judged(setting: Setting): unknown {
  try {
    return setting.workflow === undefined
      ? judgeQueueSettings(setting.answers, setting.repository, setting.target)
      : judgeQueueSettings(setting.answers, setting.repository, setting.target, setting.workflow);
  } catch (error) {
    return { threw: String(error) };
  }
}

function compare(label: string, setting: Setting, expected: Expected, differences: string[]): void {
  const actual = judged(setting);
  try {
    assert.deepEqual(actual, expected);
  } catch {
    differences.push(
      `${label}: report\n  answers  ${shown(setting)}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`,
    );
    return;
  }
  // The report lists its fields in the order of the rule text, in every case.
  const keys = Object.keys(actual as object);
  try {
    assert.deepEqual(keys, REPORT_KEYS);
  } catch {
    differences.push(
      `${label}: field order\n  expected ${REPORT_KEYS.join(',')}\n  actual   ${keys.join(',')}`,
    );
  }
}

function assertNoDifference(differences: readonly string[]): void {
  const reports = differences.filter((difference) => difference.includes(': report')).length;
  assert.deepEqual(
    differences.slice(0, 5),
    [],
    `${differences.length} differences: ${reports} in the report, ${differences.length - reports} in the field order only`,
  );
}

const READABLE_SEEDS = 3000;
const MALFORMED_SEEDS = 1800;

test('the check judges seeded readable settings as the independent oracle does', (t) => {
  const differences: string[] = [];
  const seen = new Set<string>();
  for (let seed = 1; seed <= READABLE_SEEDS; seed += 1) {
    const setting = settingOf(draftSetting(dice(seed)));
    const expected = oracleOf(setting);
    // The generator makes readable settings only.
    assert.ok(
      expected.problems.every((problem) => problem.code !== 'settings_unreadable'),
      `seed ${seed} made an unreadable setting`,
    );
    if (expected.problems.length === 0) seen.add('pass');
    for (const problem of expected.problems) {
      if (problem.code === 'direct_path') seen.add(`direct_path:${problem.rule}`);
      else if (problem.code === 'required_workflow_unbound') seen.add(`unbound:${problem.binding}`);
      else seen.add(problem.code);
      if (problem.code === 'required_workflow_missing' && expected.workflows.length > 0)
        seen.add('missing beside a listed workflow');
      if (
        problem.code === 'required_workflow_exempt' &&
        expected.workflows.some((workflow) => workflow.ruleset === problem.ruleset)
      )
        seen.add('exempt rule still listed');
    }
    for (const workflow of expected.workflows) seen.add(`pin:${workflow.pin}`);
    for (const check of expected.checks) seen.add(check.app === null ? 'check:none' : 'check:app');
    if (expected.notes.length > 0) seen.add('note');
    if (expected.rulesets.length === 3) seen.add('three rulesets');
    if ((setting.answers.rules as unknown[]).length === RULES_LIMIT - 1) seen.add('99 rules');
    seen.add(setting.workflow === undefined ? 'workflow:default' : 'workflow:given');
    compare(`readable seed ${seed}`, setting, expected, differences);
  }
  t.diagnostic(`settings compared: ${READABLE_SEEDS}`);
  for (const tag of [
    'pass',
    'queue_missing',
    'direct_path:pull_request',
    'direct_path:non_fast_forward',
    'direct_path:deletion',
    'bypass',
    'bypass_unreadable',
    'required_workflow_exempt',
    'exempt rule still listed',
    'unbound:other_repository',
    'unbound:other_ref',
    'unbound:commit_malformed',
    'required_workflow_missing',
    'missing beside a listed workflow',
    'pin:branch',
    'pin:commit',
    'check_unbound',
    'check:none',
    'check:app',
    'note',
    'three rulesets',
    '99 rules',
    'workflow:default',
    'workflow:given',
  ])
    assert.ok(seen.has(tag), `the generator never made: ${tag}`);
  assertNoDifference(differences);
});

test('the check judges seeded malformed answers as the independent oracle does', (t) => {
  const differences: string[] = [];
  const counts = new Map<Flavour, number>();
  for (let seed = 1; seed <= MALFORMED_SEEDS; seed += 1) {
    const flavour = FLAVOURS[seed % FLAVOURS.length] as Flavour;
    const { setting, victims } = malformedSetting(dice(seed), flavour);
    const expected = oracleOf(setting);
    // The generator makes exactly the unreadable kind it was asked for.
    const [problem] = expected.problems;
    assert.equal(expected.problems.length, 1, `seed ${seed} ${flavour}`);
    assert.ok(problem !== undefined && problem.code === 'settings_unreadable', `seed ${seed}`);
    assert.equal(problem.read, READ_OF[flavour], `seed ${seed} ${flavour}`);
    if (problem.read === 'ruleset') assert.ok(victims.includes(problem.ruleset), `seed ${seed}`);
    counts.set(flavour, (counts.get(flavour) ?? 0) + 1);
    compare(`malformed seed ${seed} ${flavour}`, setting, expected, differences);
  }
  t.diagnostic(`answers compared: ${MALFORMED_SEEDS}`);
  for (const flavour of FLAVOURS) assert.ok((counts.get(flavour) ?? 0) > 0, flavour);
  assertNoDifference(differences);
});

// ---------------------------------------------------------------------------------------------
// The configured settings and named cases around them.

const OWN_ID = 902_114_377;
const ORGANIZATION_RULESET = 1_204_331;
const REPOSITORY_RULESET = 2_778_902;

interface Configured {
  readonly repository: Record<string, unknown>;
  readonly rules: Record<string, unknown>[];
  readonly rulesets: Map<number, unknown>;
}

function gateEntry(): Record<string, unknown> {
  return { repository_id: OWN_ID, path: GATE, ref: 'refs/heads/main' };
}

// One organization ruleset with the gate's workflow, one repository ruleset with the rest.
function configured(): Configured {
  const repositoryRule = (type: string, parameters?: unknown): Record<string, unknown> => ({
    type,
    ruleset_source_type: 'Repository',
    ruleset_source: REPOSITORY,
    ruleset_id: REPOSITORY_RULESET,
    ...(parameters === undefined ? {} : { parameters }),
  });
  const ruleset = (id: number, sourceType: string): Record<string, unknown> => ({
    id,
    name: `ruleset ${id}`,
    target: 'branch',
    source_type: sourceType,
    enforcement: 'active',
    bypass_actors: [],
    current_user_can_bypass: 'never',
  });
  return {
    repository: { id: OWN_ID, name: 'project', full_name: REPOSITORY },
    rules: [
      repositoryRule('pull_request', {
        required_approving_review_count: 0,
        dismiss_stale_reviews_on_push: false,
        require_code_owner_review: false,
        require_last_push_approval: false,
        required_review_thread_resolution: false,
      }),
      repositoryRule('non_fast_forward'),
      repositoryRule('deletion'),
      repositoryRule('required_status_checks', {
        strict_required_status_checks_policy: false,
        do_not_enforce_on_create: false,
        required_status_checks: [{ context: 'ci-gate', integration_id: ACTIONS_APP }],
      }),
      repositoryRule('merge_queue', {
        merge_method: 'SQUASH',
        max_entries_to_build: 5,
        max_entries_to_merge: 5,
        min_entries_to_merge: 1,
        min_entries_to_merge_wait_minutes: 0,
        grouping_strategy: 'ALLGREEN',
        check_response_timeout_minutes: 60,
      }),
      {
        type: 'workflows',
        ruleset_source_type: 'Organization',
        ruleset_source: 'example',
        ruleset_id: ORGANIZATION_RULESET,
        parameters: { do_not_enforce_on_create: false, workflows: [gateEntry()] },
      },
    ],
    rulesets: new Map<number, unknown>([
      [ORGANIZATION_RULESET, ruleset(ORGANIZATION_RULESET, 'Organization')],
      [REPOSITORY_RULESET, ruleset(REPOSITORY_RULESET, 'Repository')],
    ]),
  };
}

function settingFrom(answers: Configured, workflow?: string): Setting {
  return {
    answers: { repository: answers.repository, rules: answers.rules, rulesets: answers.rulesets },
    repository: REPOSITORY,
    target: 'main',
    workflow,
  };
}

function ruleOf(answers: Configured, type: string): Record<string, unknown> {
  const rule = answers.rules.find((candidate) => candidate['type'] === type);
  if (rule === undefined) throw new Error(`no ${type} rule in the configured settings`);
  return rule;
}

function gateParameters(answers: Configured): Record<string, unknown> {
  return ruleOf(answers, 'workflows')['parameters'] as Record<string, unknown>;
}

function setParameters(answers: Configured, type: string, value: unknown): void {
  const rule = ruleOf(answers, type);
  if (value === ABSENT) delete rule['parameters'];
  else rule['parameters'] = value;
}

interface NamedCase {
  readonly name: string;
  readonly edit: (answers: Configured) => void;
  readonly workflow?: string;
  // The problems by the rule text, written out by hand.
  readonly problems: readonly Finding[];
}

const UNREADABLE_RULES: readonly Finding[] = [{ code: 'settings_unreadable', read: 'rules' }];
const nothing = (): void => {};
const valueName = (value: unknown): string => (value === ABSENT ? 'absent' : JSON.stringify(value));

function namedCases(): NamedCase[] {
  const cases: NamedCase[] = [
    { name: 'the configured settings', edit: nothing, problems: [] },
    {
      name: 'an entry at another path only',
      edit: (answers) => {
        gateParameters(answers)['workflows'] = [{ ...gateEntry(), path: OTHER_WORKFLOW }];
      },
      problems: [{ code: 'required_workflow_missing', path: GATE }],
    },
    {
      name: 'the gate path beside another path',
      edit: (answers) => {
        gateParameters(answers)['workflows'] = [
          { ...gateEntry(), path: OTHER_WORKFLOW },
          gateEntry(),
        ];
      },
      problems: [],
    },
    {
      name: 'the gate path only in an unbound entry',
      edit: (answers) => {
        gateParameters(answers)['workflows'] = [{ ...gateEntry(), ref: 'refs/heads/other' }];
      },
      problems: [
        {
          code: 'required_workflow_unbound',
          binding: 'other_ref',
          ruleset: ORGANIZATION_RULESET,
        },
        { code: 'required_workflow_missing', path: GATE },
      ],
    },
    {
      name: 'another workflow argument',
      edit: nothing,
      workflow: OTHER_WORKFLOW,
      problems: [{ code: 'required_workflow_missing', path: OTHER_WORKFLOW }],
    },
    { name: 'the gate workflow argument given', edit: nothing, workflow: GATE, problems: [] },
    {
      name: 'the exemption true',
      edit: (answers) => {
        gateParameters(answers)['do_not_enforce_on_create'] = true;
      },
      problems: [{ code: 'required_workflow_exempt', ruleset: ORGANIZATION_RULESET }],
    },
    {
      name: 'the exemption false',
      edit: (answers) => {
        gateParameters(answers)['do_not_enforce_on_create'] = false;
      },
      problems: [],
    },
    {
      name: 'the exemption true before the entry problems of its rule',
      edit: (answers) => {
        const parameters = gateParameters(answers);
        parameters['do_not_enforce_on_create'] = true;
        parameters['workflows'] = [{ ...gateEntry(), repository_id: OWN_ID + 1 }];
      },
      problems: [
        { code: 'required_workflow_exempt', ruleset: ORGANIZATION_RULESET },
        {
          code: 'required_workflow_unbound',
          binding: 'other_repository',
          ruleset: ORGANIZATION_RULESET,
        },
        { code: 'required_workflow_missing', path: GATE },
      ],
    },
  ];
  for (const value of [ABSENT, null, 'false', 'true', 0, 1, [], {}])
    cases.push({
      name: `the exemption ${valueName(value)}`,
      edit: (answers) => {
        const parameters = gateParameters(answers);
        if (value === ABSENT) delete parameters['do_not_enforce_on_create'];
        else parameters['do_not_enforce_on_create'] = value;
      },
      problems: UNREADABLE_RULES,
    });
  for (const type of OBJECT_PARAMETER_TYPES) {
    for (const value of [ABSENT, null, [], 'parameters', 0, true])
      cases.push({
        name: `${type} with parameters ${valueName(value)}`,
        edit: (answers) => setParameters(answers, type, value),
        problems: UNREADABLE_RULES,
      });
    cases.push({ name: `${type} with its parameters object`, edit: nothing, problems: [] });
  }
  for (const type of ['merge_queue', 'pull_request'])
    cases.push({
      name: `${type} with an empty parameters object`,
      edit: (answers) => setParameters(answers, type, {}),
      problems: [],
    });
  for (const type of NO_PARAMETER_TYPES) {
    for (const value of [{}, { enabled: true }, null, [], false, 0, ''])
      cases.push({
        name: `${type} with a parameters key, ${valueName(value)}`,
        edit: (answers) => setParameters(answers, type, value),
        problems: UNREADABLE_RULES,
      });
    cases.push({ name: `${type} without a parameters key`, edit: nothing, problems: [] });
  }
  for (const value of [ABSENT, null, [], 'parameters', {}])
    cases.push({
      name: `a rule of another type with parameters ${valueName(value)}`,
      edit: (answers) => {
        const rule: Record<string, unknown> = {
          type: 'required_signatures',
          ruleset_source_type: 'Repository',
          ruleset_source: REPOSITORY,
          ruleset_id: REPOSITORY_RULESET,
        };
        put(rule, 'parameters', value);
        answers.rules.push(rule);
      },
      problems: [],
    });
  cases.push(
    {
      name: 'a shape fault beside a missing ruleset answer',
      edit: (answers) => {
        setParameters(answers, 'merge_queue', null);
        answers.rulesets.delete(REPOSITORY_RULESET);
      },
      problems: UNREADABLE_RULES,
    },
    {
      name: 'a parameters key on deletion beside a missing ruleset answer',
      edit: (answers) => {
        setParameters(answers, 'deletion', {});
        answers.rulesets.delete(ORGANIZATION_RULESET);
      },
      problems: UNREADABLE_RULES,
    },
    {
      name: 'a missing ruleset answer with well-formed rules',
      edit: (answers) => {
        answers.rulesets.delete(REPOSITORY_RULESET);
      },
      problems: [{ code: 'settings_unreadable', read: 'ruleset', ruleset: REPOSITORY_RULESET }],
    },
  );
  return cases;
}

test('named cases of the gate workflow, the exemption and the rule shapes, with their twins', (t) => {
  const differences: string[] = [];
  const cases = namedCases();
  for (const named of cases) {
    const answers = configured();
    named.edit(answers);
    const setting = settingFrom(answers, named.workflow);
    const expected = oracleOf(setting);
    // The oracle agrees with the problems written out by hand from the rule text.
    assert.deepEqual(expected.problems, named.problems, `oracle: ${named.name}`);
    compare(named.name, setting, expected, differences);
  }
  t.diagnostic(`named cases compared: ${cases.length}`);
  assertNoDifference(differences);
});

test('the configured settings pass with no problem', () => {
  assert.equal(GATE_WORKFLOW, GATE);
  const expected: Expected = {
    repository: REPOSITORY,
    target: 'main',
    problems: [],
    workflows: [
      { path: GATE, ref: 'refs/heads/main', pin: 'branch', ruleset: ORGANIZATION_RULESET },
    ],
    checks: [{ context: 'ci-gate', app: ACTIONS_APP }],
    notes: [{ code: 'candidate_satisfiable', context: 'ci-gate' }],
    rulesets: [REPOSITORY_RULESET, ORGANIZATION_RULESET],
  };
  for (const workflow of [undefined, GATE]) {
    const setting = settingFrom(configured(), workflow);
    assert.deepEqual(oracleOf(setting), expected);
    const actual = judged(setting);
    assert.deepEqual(actual, expected);
    assert.deepEqual(Object.keys(actual as object), REPORT_KEYS);
  }
});
