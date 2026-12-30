import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import type { SourceAvailability } from '../src/agents/model-store.ts';
import { standardClientEdits, standardPlan } from '../src/agents/standard.ts';

const all = { claude: true, codex: true, agy: true };
const empty = { existingAgents: [], routedRoles: [], foundClients: all };

test('the standard matrix follows the clients that were found', () => {
  for (const [bits, count] of [0, 8, 8, 16, 11, 19, 19, 27].entries()) {
    const foundClients = {
      claude: Boolean(bits & 1),
      codex: Boolean(bits & 2),
      agy: Boolean(bits & 4),
    };
    const edits = standardClientEdits({ ...empty, foundClients });
    assert.equal(edits.length, count);
    assert.equal(
      edits.filter((e) => e.client === 'claude-code').length,
      foundClients.claude ? 8 : 0,
    );
    assert.equal(edits.filter((e) => e.client === 'codex').length, foundClients.codex ? 8 : 0);
    assert.equal(edits.filter((e) => e.client === 'antigravity').length, foundClients.agy ? 11 : 0);
    assert.ok(edits.every((e) => e.client !== null && !e.remove));
  }
  const edits = standardClientEdits(empty);
  assert.equal(new Set(edits.map((edit) => edit.agent)).size, 11);
  assert.equal(new Set(edits.map((edit) => edit.agent + '/' + edit.client)).size, 27);
  assert.ok(!edits.some((edit) => edit.agent === 'advisor-protective' && edit.client === 'codex'));
  assert.deepEqual(
    edits.filter((edit) => edit.callerModel),
    [
      {
        agent: 'helper',
        client: 'claude-code',
        remove: false,
        callerModel: true,
        models: ['claude-sonnet-5-6:high', 'claude-haiku-5-5:low'],
      },
    ],
  );
});

test('a configured name stays entirely with its owner and a known list takes precedence over prices', () => {
  const input = {
    ...empty,
    existingAgents: [{ agent: 'implementer', client: 'codex' as const }],
    routedRoles: ['architect'],
  };
  const remaining = standardClientEdits(input);
  assert.equal(remaining.length, 21);
  assert.ok(remaining.every((e) => e.agent !== 'implementer' && e.agent !== 'architect'));
  const source = (source: SourceAvailability['source'], names: string[]): SourceAvailability => ({
    source,
    names,
    fetchedAt: '2026-12-01T00:00:00Z',
    stale: false,
    ageDays: 0,
    efforts: {},
    effortBasis: {},
  });
  const lists = {
    'claude-code': source('claude-code', ['claude-haiku-5-5']),
    codex: source('codex', []),
    antigravity: source('antigravity', []),
  };
  const { edits, skipped } = standardPlan({ ...input, lists });
  assert.deepEqual(edits, []);
  assert.equal(skipped.length, 21);
  assert.deepEqual(
    skipped.find((e) => e.agent === 'helper' && e.client === 'claude-code'),
    {
      agent: 'helper',
      client: 'claude-code',
      unavailable: 'claude-sonnet-5-6:high',
    },
  );
  const complete = source('claude-code', ['claude-haiku-5-5', 'claude-sonnet-5-6']);
  assert.deepEqual(
    standardClientEdits({ ...input, lists: { ...lists, 'claude-code': complete } }).find(
      (e) => e.agent === 'helper',
    )?.models,
    ['claude-sonnet-5-6:high', 'claude-haiku-5-5:low'],
  );
  assert.deepEqual(
    standardClientEdits({
      ...input,
      lists: { ...lists, 'claude-code': source('claude-code', []) },
    }),
    [],
  );
});

type Prompt = readonly [string, string, string, boolean?];

function examples(rows: readonly object[]): readonly Prompt[] {
  const scripts = ['overview', 'agents']
    .map((name) => readFileSync(new URL('../src/ui/page/' + name + '.js', import.meta.url), 'utf8'))
    .join('\n');
  return runInNewContext(
    scripts + '; agExamplePrompts({report:{workingFolder:{state:"read",matrix:{matrix:rows}}}})',
    { rows },
  );
}

test('the prompts change a model or effort in the same client when the project offers a choice', () => {
  const pair = (provider: string, model: string, effort: string) => ({
    profiles: [{ provider, model, effort }],
  });
  const current = {
    agent: 'implementer',
    set: {
      'claude-code': pair('anthropic', 'local-one', 'high'),
      codex: pair('openai', 'local-two', 'high'),
    },
  };
  const same = { ...current, agent: 'helper' };
  const different = {
    agent: 'architect',
    set: {
      'claude-code': pair('anthropic', 'alternate', 'high'),
      codex: pair('openai', 'local-two', 'medium'),
    },
  };
  const [one, later, review] = examples([current, same, different]);
  assert.match(one![1], /alternate at high effort for the implementer in Claude Code/u);
  assert.match(later![1], /local-two at medium effort for the implementer in Codex/u);
  assert.equal(
    later![1],
    'From now on, use local-two at medium effort for the implementer in Codex. Save it with `temrax agents set` as a separate change.',
  );
  assert.match(later![2], /run the command yourself/u);
  assert.equal(review![1], 'Skip the review.');
  assert.equal(review![3], false);
  const explanation =
    'The default branch decides whether a review is required and who reviews. If one is required, delivery still asks for it.';
  assert.equal(review![2], explanation);
  assert.equal(examples([])[2]![2], explanation);
  assert.match(examples([current, same])[0]![2], /Adapt it/u);
  const router = { agent: 'review', set: { temrax: pair('openai', 'router-only', 'high') } };
  for (const example of examples([router]).slice(0, 2)) {
    assert.match(example[1], /<model>/u);
    assert.doesNotMatch(example[1], /router-only/u);
  }
});

test('the optional table has a visible name with and without the standard choices', () => {
  const script = ['overview', 'agents']
    .map((name) => readFileSync(new URL('../src/ui/page/' + name + '.js', import.meta.url), 'utf8'))
    .join('\n');
  for (const missingClients of [[], ['codex']]) {
    const titles: string[] = [];
    let label: string | undefined;
    const standard = {
      hasMatrix: true,
      edits: [],
      missingClients,
      optional: [{ agent: 'qa-engineer', guide: 'See the guide.' }],
    };
    runInNewContext(
      script +
        '; agStandardPanel({standard, report:{workingFolder:{state:"read",fingerprint:"abc"}}})',
      {
        standard,
        muted: String,
        code: String,
        h(tag: string, props: Record<string, string> | null, text: unknown) {
          if ((tag === 'h3' || tag === 'summary') && text === 'Optional router agents' && props?.id)
            titles.push(props.id);
          if (tag === 'table') label = props?.['aria-labelledby'];
        },
      },
    );
    assert.ok(label);
    assert.deepEqual(titles, [label]);
  }
});
