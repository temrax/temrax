import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { mergeGovernanceSettings, operationSettings, resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { makeHost } from './support/world.ts';

function project(t: TestContext) {
  const { root, host, lines } = makeHost(t);
  const dir = join(root, 'project');
  mkdirSync(dir);
  const path = (name: string) => join(dir, name);
  return {
    path,
    read: (name: string) => readFileSync(path(name), 'utf8'),
    answer: () => JSON.parse(lines.at(-1)!),
    init: () => run(['init', '--repository', dir], host),
  };
}

const files = ['temrax.config.json', 'AGENTS.md', 'CLAUDE.md', '.claude/settings.json'];

test('init preserves project text and writes the same single-user files only once', async (t) => {
  const p = project(t);
  const own = '# Project\r\n\r\nKeep this line.';
  for (const name of ['AGENTS.md', 'CLAUDE.md']) writeFileSync(p.path(name), own);
  assert.equal(await p.init(), EXIT.passed);
  const snapshot = files.map(p.read);
  const config = resolveConfig({ project: p.read('temrax.config.json') });
  assert.equal(operationSettings(config).mode, 'single-user');
  assert.equal(evidenceSettings(config).verify.effectLevel, 'required');
  assert.equal(mergeGovernanceSettings(config).gate.effectLevel, 'required');
  assert.ok(p.read('AGENTS.md').startsWith(own));
  assert.match(p.read('AGENTS.md'), /<!-- temrax:start -->[\s\S]+<!-- temrax:end -->/u);
  assert.ok(p.read('CLAUDE.md').startsWith(own));
  assert.match(p.read('CLAUDE.md'), /^@AGENTS\.md$/mu);
  const { deny } = JSON.parse(p.read('.claude/settings.json')).permissions;
  for (const rule of [
    'Read(**/.env*)',
    'Read(**/*.key)',
    'Read(**/auth.json)',
    'Read(**/.local/**)',
  ])
    assert.ok(deny.includes(rule), rule);
  assert.equal(await p.init(), EXIT.passed);
  assert.deepEqual(p.answer().changed, []);
  assert.deepEqual(files.map(p.read), snapshot);
});

test('setup accepts the same instructions before and after Markdown formatting', async (t) => {
  const p = project(t);
  const path = p.path('AGENTS.md');
  writeFileSync(path, '# Project\n');
  assert.equal(await p.init(), EXIT.passed);
  const formatted = p.read('AGENTS.md');
  const marker = '<!-- temrax:start -->\n';
  assert.ok(formatted.includes(marker + '\n## SHIP'));
  const compact = formatted.replace(marker + '\n', marker);
  for (const text of [compact, formatted, compact.replaceAll('\n', '\r\n')]) {
    writeFileSync(path, text);
    assert.equal(await p.init(), EXIT.passed);
    assert.deepEqual(p.answer().changed, []);
    assert.equal(p.read('AGENTS.md'), text);
  }
  for (const text of [
    compact + formatted,
    formatted.replace('## SHIP', '## Edited'),
    formatted.replace('<!-- temrax:end -->', ''),
  ]) {
    writeFileSync(path, text);
    assert.equal(await p.init(), EXIT.refused);
    assert.equal(p.answer().refusal, 'init_conflict');
    assert.equal(p.read('AGENTS.md'), text);
  }
});

test('init refuses foreign settings or a changed block before writing anything', async (t) => {
  for (const [name, text] of [
    ['temrax.config.json', '{"schemaVersion":5}'],
    ['.claude/settings.json', '{"permissions":{"allow":[]}}'],
    ['AGENTS.md', '<!-- temrax:start -->\nProject rule\n<!-- temrax:end -->'],
    ['AGENTS.md', '<!-- temrax:end -->'],
  ] as const) {
    const p = project(t);
    if (name.startsWith('.claude/')) mkdirSync(p.path('.claude'));
    writeFileSync(p.path(name), text);
    assert.equal(await p.init(), EXIT.refused);
    assert.equal(p.answer().refusal, 'init_conflict');
    assert.equal(p.read(name), text);
    assert.deepEqual(
      files.filter((f) => existsSync(p.path(f))),
      [name],
    );
  }
});

test('setup does not append through a second name for another document', async (t) => {
  const p = project(t);
  const other = p.path('project-notes.md');
  writeFileSync(other, 'Keep these notes.');
  linkSync(other, p.path('AGENTS.md'));
  assert.equal(await p.init(), EXIT.refused);
  assert.equal(p.answer().refusal, 'init_conflict');
  assert.equal(p.read('project-notes.md'), 'Keep these notes.');
  assert.ok(!existsSync(p.path('temrax.config.json')));
});

test('the client directory cannot redirect setup to another folder', async (t) => {
  const p = project(t);
  const outside = p.path('../outside');
  mkdirSync(outside);
  symlinkSync(outside, p.path('.claude'), 'junction');
  assert.equal(await p.init(), EXIT.refused);
  assert.equal(p.answer().refusal, 'init_conflict');
  assert.ok(!existsSync(join(outside, 'settings.json')));
  assert.ok(!existsSync(p.path('AGENTS.md')));
});

test('the generated procedure keeps the evidence inside delivery and selects the Python stack', async (t) => {
  const p = project(t);
  writeFileSync(p.path('pyproject.toml'), '[project]\nname = "toy"\n');
  assert.equal(await p.init(), EXIT.passed);
  assert.equal(p.answer().stack, 'python');
  const config = resolveConfig({ project: p.read('temrax.config.json') });
  assert.equal(evidenceSettings(config).stack.adapter, 'python');
  assert.match(p.read('AGENTS.md'), /temrax deliver/u);
  assert.doesNotMatch(p.read('AGENTS.md'), /--green|--pull-request|--repository-name/u);
  assert.equal(await p.init(), EXIT.passed);
  assert.deepEqual(p.answer().changed, []);
});
