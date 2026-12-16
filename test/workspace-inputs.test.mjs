// Antigravity can load instructions from a subfolder when it is opened as a workspace.
// Check the Git names and modes without following links or opening the client files.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

function unexpected(path, mode) {
  if (path === 'AGENTS.md' || path === '.agents/hooks.json')
    return mode !== '100644' && mode !== '100755';
  const parts = path.split('/').map((part) => part.replace(/[. ]+$/u, '').toLowerCase());
  return (
    parts.at(-1) === 'agents.md' ||
    parts.at(-1) === 'gemini.md' ||
    parts.some((name) => ['.gemini', '.agents', '.agent', '_agents', '_agent'].includes(name))
  );
}

test('only the shared instructions and optional session hook can steer the workspace', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const listing = execFileSync('git', ['ls-files', '--stage', '-z'], {
    cwd: root,
    encoding: 'utf8',
  });
  const paths = listing
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t');
      assert.ok(tab > 0);
      return { path: entry.slice(tab + 1), mode: entry.slice(0, 6) };
    });
  assert.ok(paths.some(({ path }) => path === 'AGENTS.md'));
  assert.deepEqual(
    paths.filter(({ path, mode }) => unexpected(path, mode)),
    [],
  );
});

test('alternate rule names and links cannot add another instruction source', () => {
  for (const path of [
    'agents.MD',
    'sub/AGENTS.md',
    'sub/GEMINI.md.',
    '.gemini/config.json',
    'sub/.GeMiNi ./settings.json',
    '.agents',
    '.agents/hooks.JSON',
    '.agents/rules.json',
    'sub/.agents/hooks.json',
    'sub/.Agent ./rules/x.md',
    '_agents/plugins.json',
    '_agent/skills/x/SKILL.md',
  ])
    assert.equal(unexpected(path, '100644'), true, path);
  for (const path of ['sub/.gemini', 'sub/.agents', '_agent'])
    assert.equal(unexpected(path, '120000'), true, path);
  for (const path of ['AGENTS.md', '.agents/hooks.json']) {
    assert.equal(unexpected(path, '120000'), true, path);
    assert.equal(unexpected(path, '100644'), false, path);
  }
  for (const path of ['AGENTS.md.txt', 'tools/agent.ts', '_agents2/data', 'docs/.agents.md'])
    assert.equal(unexpected(path, '100644'), false, path);
});
