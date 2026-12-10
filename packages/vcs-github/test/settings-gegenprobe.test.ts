// Counter-test of `judgeQueueSettings`, the check that the GitHub settings keep the target branch
// behind the merge queue. The oracle below was written independently, from the rule text of the
// check alone, not from its implementation or its own tests. Seeded readable settings, seeded
// malformed answers and the configured settings are judged by both, and the whole reports are
// compared. Pure: no file system, no process, no network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeQueueSettings, type QueueSettingsAnswers } from '../src/index.ts';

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
  | { readonly code: 'required_workflow_missing' }
  | {
      readonly code: 'required_workflow_unbound';
      readonly binding: Binding;
      readonly ruleset: number;
    }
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

const ACTIONS_APP = 15368;
const RULES_LIMIT = 100;
const DIRECT_RULES: readonly DirectRule[] = ['pull_request', 'non_fast_forward', 'deletion'];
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

  const rulesAnswer: unknown = answers.rules;
  if (!Array.isArray(rulesAnswer) || rulesAnswer.length >= RULES_LIMIT) return rulesUnreadable;
  const rules: { type: string; ruleset: number; parameters: unknown }[] = [];
  for (const entry of rulesAnswer as unknown[]) {
    if (!isObject(entry)) return rulesUnreadable;
    const type = entry['type'];
    const ruleset = entry['ruleset_id'];
    if (typeof type !== 'string' || !isPositiveInteger(ruleset)) return rulesUnreadable;
    rules.push({ type, ruleset, parameters: entry['parameters'] });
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

  const workflowRules: { ruleset: number; entries: ReadWorkflow[] }[] = [];
  const checks: Check[] = [];
  for (const rule of rules) {
    if (rule.type === 'workflows') {
      const listed = isObject(rule.parameters) ? rule.parameters['workflows'] : undefined;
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
      workflowRules.push({ ruleset: rule.ruleset, entries });
    } else if (rule.type === 'required_status_checks') {
      const listed = isObject(rule.parameters)
        ? rule.parameters['required_status_checks']
        : undefined;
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
  if (!has('workflows')) problems.push({ code: 'required_workflow_missing' });
  const workflows: Workflow[] = [];
  for (const rule of workflowRules) {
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
    path: d.pick([
      '.github/workflows/queue-gate.yml',
      '.github/workflows/ci.yml',
      'workflows/other.yaml',
      '',
    ]),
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
      do_not_enforce_on_create: d.chance(0.5),
      workflows: Array.from({ length: count }, () => workflowEntry(d, repositoryId, target)),
    };
  } else if (type === 'required_status_checks') {
    const count = d.below(4);
    rule['parameters'] = {
      strict_required_status_checks_policy: d.chance(0.5),
      required_status_checks: Array.from({ length: count }, () => statusCheck(d)),
    };
  } else put(rule, 'parameters', looseParameters(d));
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
}

function draftSetting(d: Dice): Draft {
  const target = d.pick(TARGETS);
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
  return { target, repositoryId, rulesetIds, repository, rulesAnswer: ABSENT, rules, rulesets };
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
  | 'rules_length'
  | 'workflows_parameters'
  | 'checks_parameters'
  | 'ruleset';
const FLAVOURS: readonly Flavour[] = [
  'repository',
  'rules_shape',
  'rules_length',
  'workflows_parameters',
  'checks_parameters',
  'ruleset',
];
const READ_OF: Readonly<Record<Flavour, 'repository' | 'rules' | 'ruleset'>> = {
  repository: 'repository',
  rules_shape: 'rules',
  rules_length: 'rules',
  workflows_parameters: 'rules',
  checks_parameters: 'rules',
  ruleset: 'ruleset',
};

function badRuleEntry(d: Dice, ruleset: number): unknown {
  return d.pick([
    null,
    5,
    'merge_queue',
    [],
    { ruleset_id: ruleset },
    { type: 7, ruleset_id: ruleset },
    { type: null, ruleset_id: ruleset },
    { type: 'merge_queue' },
    { type: 'merge_queue', ruleset_id: 0 },
    { type: 'deletion', ruleset_id: -ruleset },
    { type: 'deletion', ruleset_id: 1.5 },
    { type: 'deletion', ruleset_id: String(ruleset) },
    { type: 'deletion', ruleset_id: null },
  ]);
}

function badWorkflowParameters(d: Dice, draft: Draft): unknown {
  const good = workflowEntry(d, draft.repositoryId, draft.target);
  const own = draft.repositoryId;
  const path = '.github/workflows/queue-gate.yml';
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
  return d.pick<unknown>([
    ABSENT,
    null,
    {},
    'workflows',
    { workflows: null },
    { workflows: 'queue-gate' },
    { workflows: [] },
    { workflows: {} },
    { do_not_enforce_on_create: false, workflows: entries },
    { workflows: entries },
  ]);
}

function badCheckParameters(d: Dice): unknown {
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
  return d.pick<unknown>([
    ABSENT,
    null,
    {},
    'checks',
    { required_status_checks: null },
    { required_status_checks: 'ci-gate' },
    { required_status_checks: {} },
    { strict_required_status_checks_policy: true, required_status_checks: entries },
    { required_status_checks: entries },
  ]);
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
    case 'rules_length': {
      const length = d.pick([RULES_LIMIT, RULES_LIMIT + 1, RULES_LIMIT + 50]);
      while (draft.rules.length < length)
        insertAnywhere(d, draft.rules, otherRule(d, d.pick(draft.rulesetIds)));
      break;
    }
    case 'workflows_parameters': {
      const rule = ruleBase(d, 'workflows', d.pick(draft.rulesetIds));
      put(rule, 'parameters', badWorkflowParameters(d, draft));
      insertAnywhere(d, draft.rules, rule);
      break;
    }
    case 'checks_parameters': {
      const rule = ruleBase(d, 'required_status_checks', d.pick(draft.rulesetIds));
      put(rule, 'parameters', badCheckParameters(d));
      insertAnywhere(d, draft.rules, rule);
      break;
    }
    case 'ruleset': {
      const count = 1 + d.below(2);
      for (const id of draft.rulesetIds.slice(0, count)) {
        victims.push(id);
        if (!mentionedIds(draft.rules).includes(id))
          insertAnywhere(d, draft.rules, otherRule(d, id));
        const bad = d.pick<unknown>([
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
        if (bad === ABSENT) draft.rulesets.delete(id);
        else draft.rulesets.set(id, bad);
      }
      break;
    }
  }
  return { setting: settingOf(draft), victims };
}

// ---------------------------------------------------------------------------------------------
// Comparison.

function shown(setting: Setting): string {
  return JSON.stringify({
    target: setting.target,
    repository: setting.answers.repository,
    rules: setting.answers.rules,
    rulesets: [...setting.answers.rulesets],
  });
}

function compare(label: string, setting: Setting, expected: Expected, differences: string[]): void {
  let actual: unknown;
  try {
    actual = judgeQueueSettings(setting.answers, setting.repository, setting.target);
  } catch (error) {
    actual = { threw: String(error) };
  }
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
    const expected = expectedReport(setting.answers, setting.repository, setting.target);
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
    }
    for (const workflow of expected.workflows) seen.add(`pin:${workflow.pin}`);
    for (const check of expected.checks) seen.add(check.app === null ? 'check:none' : 'check:app');
    if (expected.notes.length > 0) seen.add('note');
    if (expected.rulesets.length === 3) seen.add('three rulesets');
    if ((setting.answers.rules as unknown[]).length === RULES_LIMIT - 1) seen.add('99 rules');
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
    'required_workflow_missing',
    'unbound:other_repository',
    'unbound:other_ref',
    'unbound:commit_malformed',
    'pin:branch',
    'pin:commit',
    'check_unbound',
    'check:none',
    'check:app',
    'note',
    'three rulesets',
    '99 rules',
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
    const expected = expectedReport(setting.answers, setting.repository, setting.target);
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

test('the configured settings pass with no problem', () => {
  const repositoryId = 902_114_377;
  const organizationRuleset = 1_204_331;
  const repositoryRuleset = 2_778_902;
  const repositoryRule = (type: string, parameters?: unknown): Record<string, unknown> => ({
    type,
    ruleset_source_type: 'Repository',
    ruleset_source: REPOSITORY,
    ruleset_id: repositoryRuleset,
    ...(parameters === undefined ? {} : { parameters }),
  });
  const rules = [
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
      ruleset_id: organizationRuleset,
      parameters: {
        do_not_enforce_on_create: false,
        workflows: [
          {
            repository_id: repositoryId,
            path: '.github/workflows/queue-gate.yml',
            ref: 'refs/heads/main',
          },
        ],
      },
    },
  ];
  const ruleset = (id: number, sourceType: string): Record<string, unknown> => ({
    id,
    name: `ruleset ${id}`,
    target: 'branch',
    source_type: sourceType,
    enforcement: 'active',
    bypass_actors: [],
    current_user_can_bypass: 'never',
  });
  const setting: Setting = {
    answers: {
      repository: { id: repositoryId, name: 'project', full_name: REPOSITORY },
      rules,
      rulesets: new Map<number, unknown>([
        [organizationRuleset, ruleset(organizationRuleset, 'Organization')],
        [repositoryRuleset, ruleset(repositoryRuleset, 'Repository')],
      ]),
    },
    repository: REPOSITORY,
    target: 'main',
  };
  const expected: Expected = {
    repository: REPOSITORY,
    target: 'main',
    problems: [],
    workflows: [
      {
        path: '.github/workflows/queue-gate.yml',
        ref: 'refs/heads/main',
        pin: 'branch',
        ruleset: organizationRuleset,
      },
    ],
    checks: [{ context: 'ci-gate', app: ACTIONS_APP }],
    notes: [{ code: 'candidate_satisfiable', context: 'ci-gate' }],
    rulesets: [repositoryRuleset, organizationRuleset],
  };
  assert.deepEqual(expectedReport(setting.answers, setting.repository, setting.target), expected);
  const actual = judgeQueueSettings(setting.answers, setting.repository, setting.target);
  assert.deepEqual(actual, expected);
  assert.deepEqual(Object.keys(actual), REPORT_KEYS);
});
