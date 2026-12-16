// The mixed-change guard (REQ-VERIFY-017): product code together with rules, configuration, rule
// text or CI is refused with the guard reason; a pure rule change and a pure product change pass.
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { mixedChangeGuard, ruleKindOf, type PathClass } from '../src/index.ts';

// This project requires review of tests too, including files the adapter cannot classify.
const config = resolveConfig({
  project: JSON.stringify({
    schemaVersion: 5,
    review: { required: [{ role: 'review', paths: ['toy/src/', 'toy/test/'] }] },
  }),
});
const check = (changed: readonly string[], layout: unknown) =>
  mixedChangeGuard(changed, layout, config, []);

// A toy layout as a stack adapter answers it: sources and tests are mapped, the rest is not.
function layoutOf(changed: readonly string[]): PathClass[] {
  return changed.map((path) => ({
    path,
    class: /^toy\/src\//.test(path) ? 'source' : /^toy\/test\//.test(path) ? 'test' : null,
  }));
}
const guard = (...changed: string[]) => check(changed, layoutOf(changed));

test('rule paths: configuration, CI, hooks and agent rule texts, whatever their case', () => {
  for (const [path, kind] of [
    ['temrax.config.json', 'configuration'],
    ['temrax.pin.json', 'configuration'],
    ['.temrax/settings.json', 'configuration'],
    ['.github/workflows/ci.yml', 'ci'],
    ['.github/pull_request_template.md', 'ci'],
    ['.githooks/pre-commit', 'hooks'],
    ['.husky/pre-push', 'hooks'],
    ['AGENTS.md', 'rule_text'],
    ['toy/AGENTS.md', 'rule_text'],
    ['docs/CLAUDE.md', 'rule_text'],
    ['AGENTS.override.md', 'rule_text'],
    ['CLAUDE.local.md', 'rule_text'],
    ['.claude/settings.json', 'rule_text'],
    ['.codex/hooks.json', 'rule_text'],
    ['.agents/skills/toy/SKILL.md', 'rule_text'],
    // Windows opens these as the names above.
    ['Temrax.Config.JSON', 'configuration'],
    ['temrax.config.json.', 'configuration'],
    ['.GitHub/workflows/ci.yml', 'ci'],
    ['.github ./workflows/ci.yml', 'ci'],
    ['docs/agents.md', 'rule_text'],
    // A root folder's own name: a link of that name replaces the whole folder.
    ['.temrax', 'configuration'],
    ['.github', 'ci'],
    ['.githooks', 'hooks'],
    ['.husky', 'hooks'],
    ['.claude', 'rule_text'],
    ['.codex', 'rule_text'],
    ['.Agents.', 'rule_text'],
  ] as const)
    assert.equal(ruleKindOf(path), kind, path);
  for (const path of [
    'toy/src/alpha.ts',
    'docs/toy.md',
    'toy/temrax.config.json',
    'github/workflows/ci.yml',
    'docs/.github/notes.md',
    'docs/.claude',
    'AGENTS.md.txt',
  ])
    assert.equal(ruleKindOf(path), null, path);
});

test('project instructions and client settings must be delivered separately from source', () => {
  const source = 'toy/src/alpha.ts';
  for (const path of [
    'GEMINI.md',
    'toy/src/gemini.MD. ',
    '.gemini',
    '.Gemini./config.json',
    'toy/src/.gemini',
    'toy/src/.GEMINI ./settings.json',
  ]) {
    assert.equal(ruleKindOf(path), 'rule_text', path);
    assert.deepEqual(guard(path), { outcome: 'passed', kind: 'rule' }, path);
    assert.deepEqual(
      guard(source, path),
      { outcome: 'refused', reason: 'mixed_change', rules: [path], product: [source] },
      path,
    );
  }
  for (const path of ['GEMINI.md.txt', '.gemini-example/a', 'toy/src/gemini/settings.json']) {
    assert.equal(ruleKindOf(path), null, path);
    assert.deepEqual(guard(source, path), { outcome: 'passed', kind: 'product' }, path);
  }
});

test('agent folders at any workspace depth are rules, including a link in place of a folder', () => {
  const source = 'toy/src/alpha.ts';
  for (const folder of ['.agent', '.agents', '_agent', '_agents']) {
    for (const path of [
      folder,
      `${folder}/skills/toy/SKILL.md`,
      `toy/${folder}`,
      `toy/src/${folder.toUpperCase()} ./rules/toy.md`,
    ]) {
      assert.equal(ruleKindOf(path), 'rule_text', path);
      assert.deepEqual(guard(path), { outcome: 'passed', kind: 'rule' }, path);
      assert.deepEqual(
        guard(path, source),
        { outcome: 'refused', reason: 'mixed_change', rules: [path], product: [source] },
        path,
      );
    }
    assert.equal(ruleKindOf(`.github/${folder}/hooks.json`), 'ci');
    const ordinary = `toy/src/${folder}-example/rules.md`;
    assert.equal(ruleKindOf(ordinary), null);
    assert.deepEqual(guard(ordinary, source), { outcome: 'passed', kind: 'product' });
  }
});

test('a change mixing product code with rules is refused with both path lists', () => {
  assert.deepEqual(guard('toy/src/alpha.ts', '.github/workflows/ci.yml', 'docs/toy.md'), {
    outcome: 'refused',
    reason: 'mixed_change',
    rules: ['.github/workflows/ci.yml'],
    product: ['toy/src/alpha.ts'],
  });
  for (const rule of [
    'temrax.config.json',
    '.githooks/pre-commit',
    'AGENTS.md',
    '.claude/settings.json',
    // A tracked link `.claude` to a folder of rules: Git reports the link alone.
    '.claude',
  ])
    assert.equal(guard('toy/test/alpha.test.ts', rule).outcome, 'refused', rule);
  assert.deepEqual(
    check(
      ['AGENTS.md', 'toy/src/new'],
      [
        { path: 'AGENTS.md', class: null },
        { path: 'toy/src/new', class: null },
      ],
    ),
    {
      outcome: 'refused',
      reason: 'mixed_change',
      rules: ['AGENTS.md'],
      product: ['toy/src/new'],
    },
  );
});

test('a pure rule change passes, with unmapped documents beside it', () => {
  assert.deepEqual(guard('temrax.config.json', 'temrax.pin.json', 'docs/toy.md'), {
    outcome: 'passed',
    kind: 'rule',
  });
  assert.deepEqual(guard('.github/workflows/ci.yml', 'AGENTS.md'), {
    outcome: 'passed',
    kind: 'rule',
  });
  // A rule path the adapter happens to map stays a rule path.
  assert.deepEqual(
    check(['.github/workflows/ci.yml'], [{ path: '.github/workflows/ci.yml', class: 'config' }]),
    { outcome: 'passed', kind: 'rule' },
  );
});

test('a pure product change passes, with unmapped documents beside it', () => {
  assert.deepEqual(guard('toy/src/alpha.ts', 'toy/test/alpha.test.ts', 'docs/toy.md'), {
    outcome: 'passed',
    kind: 'product',
  });
  assert.deepEqual(guard(), { outcome: 'passed', kind: 'none' });
});

test('a layout that misses, adds or repeats a path is incomplete and refuses', () => {
  const changed = ['toy/src/alpha.ts', 'AGENTS.md'];
  const layout = layoutOf(changed);
  for (const broken of [
    layout.slice(1),
    [...layout, { path: 'other.txt', class: null }],
    [...layout, layout[0]!],
    [layout[0]!, { path: 'agents.md', class: null }],
  ])
    assert.deepEqual(check(changed, broken), {
      outcome: 'refused',
      reason: 'layout_incomplete',
    });
  assert.deepEqual(check([...changed, changed[0]!], layout), {
    outcome: 'refused',
    reason: 'layout_incomplete',
  });
});

test('a layout of another form is refused as invalid, never read as a class', () => {
  const changed = ['toy/src/alpha.ts'];
  for (const layout of [
    null,
    {},
    [null],
    [['toy/src/alpha.ts', 'source']],
    [{ path: 'toy/src/alpha.ts' }],
    [{ path: 'toy/src/alpha.ts', class: 7 }],
    [{ path: 'toy/src/alpha.ts', class: 'Source Code' }],
    [{ path: 'toy/src/alpha.ts', class: 'source', extra: true }],
    [{ path: 7, class: 'source' }],
    [Object.assign(Object.create({ class: 'source' }), { path: 'toy/src/alpha.ts', other: 1 })],
  ])
    assert.deepEqual(
      check(changed, layout),
      { outcome: 'refused', reason: 'invalid_layout' },
      JSON.stringify(layout),
    );
  assert.deepEqual(check(changed, [{ path: 'toy/src/alpha.ts', class: 'source' }]), {
    outcome: 'passed',
    kind: 'product',
  });
});
