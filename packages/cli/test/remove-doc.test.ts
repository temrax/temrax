// Verifies the removal script and commands documented in `docs/delivery/remove.md` against
// real-world layouts uncovered in V1.192 `leaving` and Codex 2's pre-reading:
// - User prose mentioning `@AGENTS.md` (mid-line OR at the start of a line) in `CLAUDE.md` /
//   `GEMINI.md` stays intact while Temrax's standalone import line is removed; prose-only files
//   stay untouched.
// - A Temrax block at line 1 above user notes leaves no leading blank lines (formatter-clean),
//   a middle block preserves one blank line between user sections, and inline mentions of the
//   start marker stay intact.
// - Fresh instruction files with only a copied leading licence header are deleted instead of left
//   as orphaned comment-only files, while files with a licence header plus user text, a second
//   comment, a non-licence comment, or no Temrax section stay intact.
// - Tracked symlinks (`CLAUDE.md -> AGENTS.md`) are never overwritten or deleted.
// - CRLF line endings are preserved.
// - The documented committed (`git rm`) and uncommitted (`rm -f` / PowerShell `Remove-Item`)
//   commands delete only the exact files setup writes (never recursive folder deletes), work in
//   both symlink directions, and never touch unrelated user files sharing a skill folder.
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
import { runInNewContext } from 'node:vm';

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

function extractUncommittedShellCommand(markdown: string): readonly string[] {
  const match = /```sh\r?\n(rm [^\r\n]+temrax\.config\.json[^\r\n]*)\r?\n```/u.exec(markdown);
  assert.ok(
    match,
    'expected a single-line fenced uncommitted rm command in docs/delivery/remove.md',
  );
  return match[1]!.trim().split(/\s+/u);
}

function extractUncommittedPowerShellCommand(markdown: string): string {
  const match =
    /```powershell\r?\n([^\r\n]+temrax\.config\.json[^\r\n]*Remove-Item[^\r\n]*)\r?\n```/u.exec(
      markdown,
    );
  assert.ok(
    match,
    'expected a single-line fenced uncommitted PowerShell Remove-Item command in docs/delivery/remove.md',
  );
  return match[1]!.trim();
}

function runDocScript(t: test.TestContext, script: string, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-remove-doc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  const scriptFile = join(dir, 'remove-temrax-sections.cjs');
  writeFileSync(scriptFile, script);
  // These fixtures model imports that the setup diff confirms.
  execFileSync(process.execPath, [scriptFile, ...Object.keys(files)], { cwd: dir, stdio: 'pipe' });
  rmSync(scriptFile, { force: true });
  return {
    dir,
    exists: (name: string) => existsSync(join(dir, name)),
    read: (name: string) => readFileSync(join(dir, name), 'utf8'),
  };
}

test('removal preserves unconfirmed imports', () => {
  const script = extractRemovalScript(readRemoveMd());
  const files = new Map([
    ['CLAUDE.md', '@AGENTS.md\n'],
    ['GEMINI.md', '# Rules\r\n\r\n@./AGENTS.md\r\n'],
  ]);
  const fs = {
    lstatSync: (file: string) => ({ isFile: () => files.has(file) }),
    readFileSync: (file: string) => files.get(file),
    writeFileSync: (file: string, text: string) => files.set(file, text),
    rmSync: (file: string) => files.delete(file),
  };
  const remove = (...names: string[]) =>
    runInNewContext(script, { require: () => fs, process: { argv: ['node', 'script', ...names] } });

  const original = new Map(files);
  remove();
  assert.deepEqual(files, original);
  remove('GEMINI.md');
  assert.equal(files.get('CLAUDE.md'), original.get('CLAUDE.md'));
  assert.equal(files.get('GEMINI.md'), '# Rules\r\n');
  remove('CLAUDE.md');
  assert.equal(files.has('CLAUDE.md'), false);
});

test('remove.md script removes standalone import lines without corrupting mid-line or line-start prose', (t) => {
  const script = extractRemovalScript(readRemoveMd());
  const world = runDocScript(t, script, {
    'CLAUDE.md': '# Claude Notes\n\nPlease follow @AGENTS.md\n\n@AGENTS.md\n',
    'GEMINI.md': '# Gemini Notes\n\nRead @./AGENTS.md for conventions.\n\n@./AGENTS.md\n',
  });
  assert.equal(world.read('CLAUDE.md'), '# Claude Notes\n\nPlease follow @AGENTS.md\n');
  assert.equal(world.read('GEMINI.md'), '# Gemini Notes\n\nRead @./AGENTS.md for conventions.\n');

  // Prose starting with `@AGENTS.md` on line 1 (with a later standalone import) and CRLF prose
  // starting with `@./AGENTS.md` on line 2 (with no standalone import at all).
  const lineStartProse = runDocScript(t, script, {
    'CLAUDE.md': '@AGENTS.md contains our build instructions.\n\n@AGENTS.md\n',
    'GEMINI.md': 'See notes.\r\n@./AGENTS.md explains release steps.\r\n',
  });
  assert.equal(lineStartProse.read('CLAUDE.md'), '@AGENTS.md contains our build instructions.\n');
  assert.equal(
    lineStartProse.read('GEMINI.md'),
    'See notes.\r\n@./AGENTS.md explains release steps.\r\n',
  );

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
    execFileSync(process.execPath, [scriptFile, 'CLAUDE.md'], { cwd: dir, stdio: 'pipe' });
    rmSync(scriptFile, { force: true });
    // The standalone `@AGENTS.md` inside AGENTS.md proves CLAUDE.md -> AGENTS.md was skipped.
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), '# Shared\n\n@AGENTS.md\n');
    assert.equal(lstatSync(join(dir, 'CLAUDE.md')).isSymbolicLink(), true);
    assert.equal(readlinkSync(join(dir, 'CLAUDE.md')), 'AGENTS.md');
  }
});

test('remove.md git rm removes only Temrax files in symlink layouts and preserves unrelated user files', (t) => {
  const argv = extractGitRmCommand(readRemoveMd());
  assert.equal(argv[0], 'git');
  assert.equal(argv.includes('-r'), false, 'git rm must target exact Temrax files, never -r');

  for (const layout of [
    { targetRoot: '.agents', linkParent: '.claude', linkTarget: '../.agents/skills' },
    { targetRoot: '.claude', linkParent: '.agents', linkTarget: '../.claude/skills' },
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'temrax-remove-gitrm-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const git = (args: readonly string[]) =>
      execFileSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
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
      const skillDir = join(dir, layout.targetRoot, 'skills', name);
      mkdirSync(join(skillDir, 'agents'), { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), '# skill\n');
      writeFileSync(join(skillDir, 'agents', 'openai.yaml'), 'version: 1\n');
    }
    const userFile = join(layout.targetRoot, 'skills', 'temrax-spec', 'team-check.test.ts');
    writeFileSync(join(dir, userFile), '// user test sharing the skill folder\n');

    mkdirSync(join(dir, layout.linkParent), { recursive: true });
    let linkedSkills = false;
    try {
      symlinkSync(layout.linkTarget, join(dir, layout.linkParent, 'skills'));
      linkedSkills = true;
    } catch {
      linkedSkills = false;
    }
    git(['add', '.']);
    git(['commit', '-q', '-m', 'Setup']);

    // Dry-run must NOT select the user's own tracked file in the skill folder.
    const dryRun = git(['rm', '--dry-run', ...argv.slice(2)]);
    assert.doesNotMatch(dryRun, /team-check\.test\.ts/u);

    // Execute the exact command from docs/delivery/remove.md.
    git(argv.slice(1));

    assert.equal(existsSync(join(dir, 'temrax.config.json')), false);
    assert.equal(
      existsSync(join(dir, layout.targetRoot, 'skills', 'temrax-spec', 'SKILL.md')),
      false,
    );
    assert.equal(
      existsSync(join(dir, layout.targetRoot, 'skills', 'temrax-spec', 'agents', 'openai.yaml')),
      false,
    );
    assert.equal(
      existsSync(join(dir, userFile)),
      true,
      'user file inside skill folder must survive',
    );
    assert.equal(existsSync(join(dir, 'README.md')), true);
    if (linkedSkills) {
      assert.equal(lstatSync(join(dir, layout.linkParent, 'skills')).isSymbolicLink(), true);
      assert.equal(
        readlinkSync(join(dir, layout.linkParent, 'skills')).replaceAll('\\', '/'),
        layout.linkTarget,
      );
    }
  }
});

test('remove.md uncommitted removal commands delete only exact Temrax files and preserve user files', (t) => {
  const md = readRemoveMd();
  const shArgv = extractUncommittedShellCommand(md);
  const psCmd = extractUncommittedPowerShellCommand(md);
  assert.equal(shArgv.includes('-r'), false, 'uncommitted rm must not use -r');
  assert.equal(shArgv.includes('-rf'), false, 'uncommitted rm must not use -rf');
  assert.doesNotMatch(psCmd, /-Recurse\b/iu, 'uncommitted PowerShell Remove-Item must not recurse');

  const dir = mkdtempSync(join(tmpdir(), 'temrax-remove-uncommitted-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'temrax.config.json'), '{}\n');
  for (const name of ['temrax-spec', 'temrax-define', 'temrax-ship']) {
    const skillDir = join(dir, '.agents', 'skills', name);
    mkdirSync(join(skillDir, 'agents'), { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '# skill\n');
    writeFileSync(join(skillDir, 'agents', 'openai.yaml'), 'version: 1\n');
  }
  const userFile = join(dir, '.agents', 'skills', 'temrax-spec', 'team-check.test.ts');
  writeFileSync(userFile, '// user file\n');

  if (process.platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], { cwd: dir, stdio: 'pipe' });
  } else {
    execFileSync(shArgv[0]!, shArgv.slice(1), { cwd: dir, stdio: 'pipe' });
  }
  assert.equal(existsSync(join(dir, 'temrax.config.json')), false);
  assert.equal(existsSync(join(dir, '.agents', 'skills', 'temrax-spec', 'SKILL.md')), false);
  assert.equal(
    existsSync(join(dir, '.agents', 'skills', 'temrax-spec', 'agents', 'openai.yaml')),
    false,
  );
  assert.equal(
    existsSync(userFile),
    true,
    'uncommitted removal must preserve user files in skill folder',
  );
});

test('remove.md documents exact-file removal, Windows PowerShell, host unmark, helpers, and npx cache', () => {
  const md = readRemoveMd();
  assert.match(md, /rm -f temrax\.config\.json/u);
  assert.match(md, /git rm --ignore-unmatch temrax\.config\.json/u);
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
