// Verifies the removal script and commands documented in `docs/delivery/remove.md` against
// real-world layouts uncovered in V1.192 `leaving`:
// - User prose mentioning `@AGENTS.md` in `CLAUDE.md`/`GEMINI.md` stays intact while Temrax's
//   standalone import line is removed; prose-only files stay untouched.
// - A Temrax block at line 1 above user notes leaves no leading blank lines (formatter-clean),
//   a middle block preserves one blank line between user sections, and inline mentions of the
//   start marker stay intact.
// - Fresh instruction files with only a copied leading licence header are deleted instead of left
//   as orphaned comment-only files, while files with a licence header plus user text, a second
//   comment, a non-licence comment, or no Temrax section stay intact.
// - Tracked symlinks (`CLAUDE.md -> AGENTS.md`) are never overwritten or deleted.
// - CRLF line endings are preserved.
// - The documented `git rm` command succeeds when `.claude/skills/temrax-*` is absent (e.g.
//   symlinked `.claude/skills -> ../.agents/skills` or a 1.0.0 project without skill folders).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const REMOVE_MD_PATH = join(REPO_ROOT, 'docs/delivery/remove.md');

function readRemoveMd(): string {
  return readFileSync(REMOVE_MD_PATH, 'utf8');
}

function extractRemovalScript(markdown: string): string {
  const match = /```js\r?\n([\s\S]*?)\r?\n```/u.exec(markdown);
  assert.ok(match, 'expected a fenced js removal script block in docs/delivery/remove.md');
  return match[1]!;
}

function extractGitRmCommand(markdown: string): readonly string[] {
  const match = /```sh\r?\n(git rm [^\r\n]+)\r?\n```/u.exec(markdown);
  assert.ok(match, 'expected a single-line fenced git rm command in docs/delivery/remove.md');
  return match[1]!.trim().split(/\s+/u);
}

function runDocScript(t: test.TestContext, script: string, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-remove-doc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  const scriptFile = join(dir, 'remove-temrax-sections.cjs');
  writeFileSync(scriptFile, script);
  execFileSync(process.execPath, [scriptFile], { cwd: dir, stdio: 'pipe' });
  rmSync(scriptFile, { force: true });
  return {
    dir,
    exists: (name: string) => existsSync(join(dir, name)),
    read: (name: string) => readFileSync(join(dir, name), 'utf8'),
  };
}

test('remove.md script removes standalone import lines without corrupting prose mentions', (t) => {
  const script = extractRemovalScript(readRemoveMd());
  const world = runDocScript(t, script, {
    'CLAUDE.md': '# Claude Notes\n\nPlease follow @AGENTS.md\n\n@AGENTS.md\n',
    'GEMINI.md': '# Gemini Notes\n\nRead @./AGENTS.md for conventions.\n\n@./AGENTS.md\n',
  });
  assert.equal(world.read('CLAUDE.md'), '# Claude Notes\n\nPlease follow @AGENTS.md\n');
  assert.equal(world.read('GEMINI.md'), '# Gemini Notes\n\nRead @./AGENTS.md for conventions.\n');

  // Negative twin: prose mentioning `@AGENTS.md` with no standalone import line stays untouched.
  const proseOnly = runDocScript(t, script, {
    'CLAUDE.md': '# Claude Notes\n\nPlease follow @AGENTS.md\n',
    'GEMINI.md': '<!-- Copyright 2026 Example Corp. -->\n',
  });
  assert.equal(proseOnly.read('CLAUDE.md'), '# Claude Notes\n\nPlease follow @AGENTS.md\n');
  assert.equal(proseOnly.read('GEMINI.md'), '<!-- Copyright 2026 Example Corp. -->\n');
});

test('remove.md script handles top, middle, and inline-marker layouts cleanly', (t) => {
  const script = extractRemovalScript(readRemoveMd());
  const top = runDocScript(t, script, {
    'AGENTS.md':
      '<!-- temrax:start -->\n\n## SHIP\n\nRules.\n\n<!-- temrax:end -->\n\n# Team Style\n\nKeep PRs small.\n',
    'CLAUDE.md': '@AGENTS.md\n\n# Extra Claude Notes\n',
  });
  assert.equal(top.read('AGENTS.md'), '# Team Style\n\nKeep PRs small.\n');
  assert.equal(top.read('CLAUDE.md'), '# Extra Claude Notes\n');

  const middleAndInline = runDocScript(t, script, {
    'AGENTS.md':
      '# Project Rules\n\nKeep `<!-- temrax:start -->` intact.\n\n<!-- temrax:start -->\n\n## SHIP\n\n<!-- temrax:end -->\n\n## Team Style\n\nKeep PRs small.\n',
  });
  assert.equal(
    middleAndInline.read('AGENTS.md'),
    '# Project Rules\n\nKeep `<!-- temrax:start -->` intact.\n\n## Team Style\n\nKeep PRs small.\n',
  );
});

test('remove.md script deletes orphaned licence-header-only files without deleting real content', (t) => {
  const script = extractRemovalScript(readRemoveMd());
  const orphaned = runDocScript(t, script, {
    'AGENTS.md':
      '<!-- Copyright 2026 Example Corp. -->\n\n<!-- temrax:start -->\n\n## SHIP\n\n<!-- temrax:end -->\n',
    'CLAUDE.md': '\uFEFF<!-- SPDX-License-Identifier: Apache-2.0 -->\n\n@AGENTS.md\n',
    'GEMINI.md': '<!-- © 2026 Example Corp. -->\n\n@./AGENTS.md\n',
  });
  assert.equal(orphaned.exists('AGENTS.md'), false);
  assert.equal(orphaned.exists('CLAUDE.md'), false);
  assert.equal(orphaned.exists('GEMINI.md'), false);

  // Must NOT delete when real text, a second HTML comment, or a non-licence comment remains.
  const preserved = runDocScript(t, script, {
    'AGENTS.md':
      '<!-- Copyright 2026 Example Corp. -->\n\n<!-- team-note: keep me -->\n\n<!-- temrax:start -->\n\n## SHIP\n\n<!-- temrax:end -->\n',
    'CLAUDE.md': '<!-- Owner TODO: add project rules -->\n\n@AGENTS.md\n',
    'GEMINI.md': '<!-- Copyright 2026 Example Corp. -->\n\n# Keep Me\n\n@./AGENTS.md\n',
  });
  assert.equal(
    preserved.read('AGENTS.md'),
    '<!-- Copyright 2026 Example Corp. -->\n\n<!-- team-note: keep me -->\n',
  );
  assert.equal(preserved.read('CLAUDE.md'), '<!-- Owner TODO: add project rules -->\n');
  assert.equal(preserved.read('GEMINI.md'), '<!-- Copyright 2026 Example Corp. -->\n\n# Keep Me\n');
});

test('remove.md script preserves CRLF and does not break or follow tracked symlinks', (t) => {
  const script = extractRemovalScript(readRemoveMd());
  const crlf = runDocScript(t, script, {
    'AGENTS.md':
      '# Rules\r\n\r\nKeep clean.\r\n\r\n<!-- temrax:start -->\r\n\r\n## SHIP\r\n\r\n<!-- temrax:end -->\r\n',
    'CLAUDE.md': '@AGENTS.md\r\n',
  });
  assert.equal(crlf.read('AGENTS.md'), '# Rules\r\n\r\nKeep clean.\r\n');
  assert.equal(crlf.exists('CLAUDE.md'), false);

  // Symlink test (skip only if OS denies unprivileged symlink creation on Windows).
  const dir = mkdtempSync(join(tmpdir(), 'temrax-remove-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'AGENTS.md'),
    '# Shared\n\n@AGENTS.md\n\n<!-- temrax:start -->\n\n## SHIP\n\n<!-- temrax:end -->\n',
  );
  let linked = false;
  try {
    symlinkSync('AGENTS.md', join(dir, 'CLAUDE.md'));
    linked = true;
  } catch {
    linked = false;
  }
  if (linked) {
    const scriptFile = join(dir, 'remove-temrax-sections.cjs');
    writeFileSync(scriptFile, script);
    execFileSync(process.execPath, [scriptFile], { cwd: dir, stdio: 'pipe' });
    rmSync(scriptFile, { force: true });
    // The standalone `@AGENTS.md` inside AGENTS.md proves CLAUDE.md -> AGENTS.md was skipped.
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), '# Shared\n\n@AGENTS.md\n');
    assert.equal(lstatSync(join(dir, 'CLAUDE.md')).isSymbolicLink(), true);
    assert.equal(readlinkSync(join(dir, 'CLAUDE.md')), 'AGENTS.md');
  }
});

test('remove.md git rm command succeeds when .claude/skills/temrax-* is absent or symlinked', (t) => {
  const argv = extractGitRmCommand(readRemoveMd());
  assert.equal(argv[0], 'git');
  const dir = mkdtempSync(join(tmpdir(), 'temrax-remove-gitrm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args: readonly string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    });
  git(['init', '-q', '-b', 'main']);
  writeFileSync(join(dir, 'temrax.config.json'), '{}\n');
  writeFileSync(join(dir, 'README.md'), '# Repo\n');
  for (const name of ['temrax-spec', 'temrax-define', 'temrax-ship']) {
    const skillDir = join(dir, '.agents', 'skills', name);
    mkdirSync(join(skillDir, 'agents'), { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '# skill\n');
    writeFileSync(join(skillDir, 'agents', 'openai.yaml'), 'version: 1\n');
  }
  mkdirSync(join(dir, '.claude'), { recursive: true });
  let linkedSkills = false;
  try {
    symlinkSync('../.agents/skills', join(dir, '.claude', 'skills'));
    linkedSkills = true;
  } catch {
    linkedSkills = false;
  }
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Setup']);

  // Execute the exact command from docs/delivery/remove.md (no `.claude/skills/temrax-*` tracked).
  git(argv.slice(1));

  assert.equal(existsSync(join(dir, 'temrax.config.json')), false);
  assert.equal(existsSync(join(dir, '.agents', 'skills', 'temrax-spec')), false);
  assert.equal(existsSync(join(dir, 'README.md')), true);
  if (linkedSkills) {
    assert.equal(lstatSync(join(dir, '.claude', 'skills')).isSymbolicLink(), true);
    assert.equal(
      readlinkSync(join(dir, '.claude', 'skills')).replaceAll('\\', '/'),
      '../.agents/skills',
    );
  }
});

test('remove.md documents symlink-safe commands, Windows PowerShell, host unmark, helpers, and npx cache', () => {
  const md = readRemoveMd();
  assert.match(md, /rm -rf temrax\.config\.json/u);
  assert.match(md, /git rm -r --ignore-unmatch temrax\.config\.json/u);
  assert.match(md, /Remove-Item -Recurse -Force "\$env:USERPROFILE\\\.temrax"/u);
  assert.match(md, /temrax host unmark/u);
  assert.match(md, /\$env:LOCALAPPDATA\\Temrax/u);
  assert.match(md, /_npx/u);
  assert.match(md, /\*\*\/\.claude\/settings\.local\.json/u);
  assert.match(md, /\.config\/nextest\.toml/u);
  assert.match(md, /\.cmake\/temrax-ctest\.cmake/u);
  assert.doesNotMatch(md, /The removal was not run on Windows\./u);
  assert.doesNotMatch(md, /This page was not run with such a project\./u);
});
