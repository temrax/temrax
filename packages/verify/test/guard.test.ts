// The mixed-change guard (REQ-VERIFY-017): product code together with rules, configuration, rule
// text or CI is refused with the guard reason; a pure rule change and a pure product change pass.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mixedChangeGuard, ruleKindOf, type PathClass } from '../src/index.ts';

// A toy layout as a stack adapter answers it: sources and tests are mapped, the rest is not.
function layoutOf(changed: readonly string[]): PathClass[] {
  return changed.map((path) => ({
    path,
    class: /^toy\/src\//.test(path) ? 'source' : /^toy\/test\//.test(path) ? 'test' : null,
  }));
}
const guard = (...changed: string[]) => mixedChangeGuard(changed, layoutOf(changed));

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
});

test('a pure rule change passes, with unmapped documents beside it', () => {
  assert.deepEqual(guard('temrax.config.json', 'temrax.pin.json', 'docs/toy.md'), {
    outcome: 'passed',
  });
  assert.deepEqual(guard('.github/workflows/ci.yml', 'AGENTS.md'), { outcome: 'passed' });
  // A rule path the adapter happens to map stays a rule path.
  assert.deepEqual(
    mixedChangeGuard(
      ['.github/workflows/ci.yml'],
      [{ path: '.github/workflows/ci.yml', class: 'config' }],
    ),
    { outcome: 'passed' },
  );
});

test('a pure product change passes, with unmapped documents beside it', () => {
  assert.deepEqual(guard('toy/src/alpha.ts', 'toy/test/alpha.test.ts', 'docs/toy.md'), {
    outcome: 'passed',
  });
  assert.deepEqual(guard(), { outcome: 'passed' });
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
    assert.deepEqual(mixedChangeGuard(changed, broken), {
      outcome: 'refused',
      reason: 'layout_incomplete',
    });
  assert.deepEqual(mixedChangeGuard([...changed, changed[0]!], layout), {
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
      mixedChangeGuard(changed, layout),
      { outcome: 'refused', reason: 'invalid_layout' },
      JSON.stringify(layout),
    );
  assert.deepEqual(mixedChangeGuard(changed, [{ path: 'toy/src/alpha.ts', class: 'source' }]), {
    outcome: 'passed',
  });
});
