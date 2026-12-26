// Upgrade tests for `temrax init`: untouched generated files from earlier published versions
// (from v1.0.0 onward, read directly from Git tags) and from the previous `main` skill templates
// must renew cleanly without `init_conflict`, while any edited file stays refused and untouched.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { skillFiles } from '../src/skills.ts';
import { git } from './support/gate-world.ts';
import { commitAll, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const PUBLISHED_TAG = /^v([1-9]\d*)\.(\d+)\.(\d+)$/u;

const gitInRepo = (args: readonly string[]): string =>
  execFileSync('git', ['-C', REPO_ROOT, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const tryGitShow = (ref: string, path: string): string | null => {
  try {
    return gitInRepo(['show', `${ref}:${path}`]);
  } catch {
    return null;
  }
};

/** Loads standalone string exports (`procedure`, `skillFiles`) from a tagged Git revision. */
async function readTaggedSetupFiles(
  tag: string,
  scratch: string,
): Promise<{
  readonly procedure: string;
  readonly skills: readonly { readonly name: string; readonly text: string }[];
  readonly config: string;
  readonly claudeSettings: string;
}> {
  const procSrc = tryGitShow(tag, 'packages/cli/src/procedure.ts');
  assert.ok(procSrc !== null, `${tag} must contain packages/cli/src/procedure.ts`);
  const tagDir = join(scratch, tag.replaceAll(/[^A-Za-z0-9._-]/gu, '_'));
  mkdirSync(tagDir, { recursive: true });
  const procFile = join(tagDir, 'procedure.ts');
  writeFileSync(procFile, procSrc);
  const procMod = (await import(pathToFileURL(procFile).href)) as { readonly procedure: string };

  let skills: readonly { readonly name: string; readonly text: string }[] = [];
  const skillsSrc = tryGitShow(tag, 'packages/cli/src/skills.ts');
  if (skillsSrc !== null) {
    const skillsFile = join(tagDir, 'skills.ts');
    writeFileSync(skillsFile, skillsSrc);
    const skillsMod = (await import(pathToFileURL(skillsFile).href)) as {
      readonly skillFiles: readonly { readonly name: string; readonly text: string }[];
    };
    skills = skillsMod.skillFiles;
  }

  // Extract the exact `configuration` and `deny` literals written by `<tag>`'s `init.ts`.
  const initSrc = tryGitShow(tag, 'packages/cli/src/init.ts');
  assert.ok(initSrc !== null, `${tag} must contain packages/cli/src/init.ts`);
  const schemaMatch = /const configuration = \{\s*schemaVersion:\s*(\d+)/u.exec(initSrc);
  assert.ok(schemaMatch !== null, `${tag} init.ts must declare configuration.schemaVersion`);
  const schemaVersion = Number(schemaMatch[1]);
  const denyBlockMatch = /const deny = \[([\s\S]*?)\];/u.exec(initSrc);
  assert.ok(denyBlockMatch !== null, `${tag} init.ts must declare deny list`);
  const deny = [...denyBlockMatch[1]!.matchAll(/'([^']+)'/gu)].map((m) => m[1]!);
  assert.ok(deny.length > 0, `${tag} init.ts deny list must not be empty`);

  const config =
    JSON.stringify(
      {
        schemaVersion,
        operation: { mode: 'single-user' },
        evidence: { verify: { effectLevel: 'required' } },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      },
      null,
      2,
    ) + '\n';
  const claudeSettings = JSON.stringify({ permissions: { deny } }, null, 2) + '\n';
  return { procedure: procMod.procedure, skills, config, claudeSettings };
}

function makeProject(t: TestContext, files: Files, eol: '\n' | '\r\n' = '\n') {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'repo');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  const normalized: Record<string, string> = {};
  for (const [name, content] of Object.entries(files)) {
    normalized[name] = eol === '\r\n' ? content.replaceAll('\n', '\r\n') : content;
  }
  commitAll(folder, normalized);
  return {
    folder,
    async init() {
      const exit = await run(['init', '--repository', folder], host);
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
  };
}

const NODE_BASE: Files = {
  'package.json': JSON.stringify({ name: 'toy', scripts: { test: 'node --test' } }) + '\n',
  'test/sum.test.js':
    "import test, { type TestContext } from 'node:test';\ntest('ok', () => {});\n",
};

test('Finding 4: temrax init renews untouched previous SHIP skill files (LF and CRLF) and refuses edited ones', async (t) => {
  const shipPaths = [
    '.claude/skills/temrax-ship/SKILL.md',
    '.agents/skills/temrax-ship/SKILL.md',
  ] as const;
  const currentShip = new Map(skillFiles.map((entry) => [entry.name, entry.text]));

  // Exact pre-#502 `main` SHIP skill text (`main` instead of `the default branch`).
  const oldShipFiles: Record<string, string> = {};
  for (const entry of skillFiles) {
    oldShipFiles[entry.name] = entry.name.includes('temrax-ship/SKILL.md')
      ? entry.text.replace(
          'Where the plan and the default branch disagree about what is delivered or\nhow the product behaves today, the default branch is right.',
          'Where the plan and `main` disagree about what is delivered or how the\nproduct behaves today, `main` is right.',
        )
      : entry.text;
  }
  assert.notEqual(
    oldShipFiles['.claude/skills/temrax-ship/SKILL.md'],
    currentShip.get('.claude/skills/temrax-ship/SKILL.md'),
  );

  for (const eol of ['\n', '\r\n'] as const) {
    const label = eol === '\r\n' ? 'CRLF' : 'LF';
    const repo = makeProject(t, { ...NODE_BASE, ...oldShipFiles }, eol);
    const first = await repo.init();
    assert.equal(first.exit, EXIT.passed, `${label}: ${JSON.stringify(first.answer)}`);
    for (const path of shipPaths) {
      assert.ok(first.answer.changed.includes(path), `${label}: ${path} should be renewed`);
      const written = readFileSync(join(repo.folder, path), 'utf8');
      assert.equal(written.includes('\r\n'), eol === '\r\n', `${label}: ${path} keeps line ending`);
      assert.equal(
        written.replaceAll('\r\n', '\n'),
        currentShip.get(path),
        `${label}: ${path} updated to current text`,
      );
    }
    // Second init is idempotent once renewed.
    const second = await repo.init();
    assert.equal(second.exit, EXIT.passed, `${label} repeat: ${JSON.stringify(second.answer)}`);
    assert.deepEqual(second.answer.changed, [], `${label}: repeat init must change nothing`);
  }

  // An edited SHIP skill file (even one word changed) must still be refused with init_conflict
  // and remain byte-for-byte untouched.
  for (const editedPath of shipPaths) {
    const editedContent = oldShipFiles[editedPath]! + '\nCustom team note.\n';
    const repo = makeProject(t, {
      ...NODE_BASE,
      ...oldShipFiles,
      [editedPath]: editedContent,
    });
    const refused = await repo.init();
    assert.deepEqual(
      [refused.exit, refused.answer.refusal],
      [EXIT.refused, 'init_conflict'],
      `${editedPath} edit must refuse`,
    );
    assert.match(
      String(refused.answer.message),
      new RegExp(editedPath.replaceAll('.', '\\.'), 'u'),
    );
    assert.equal(
      readFileSync(join(repo.folder, editedPath), 'utf8'),
      editedContent,
      `${editedPath} must stay untouched on refusal`,
    );
  }
});

test('Class guard: temrax init upgrades untouched files from every published release tag (v1.0.0 onward) cleanly', async (t) => {
  const publishedTags = gitInRepo(['tag', '--list', 'v*', '--sort=v:refname'])
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((tag) => PUBLISHED_TAG.test(tag));
  assert.ok(
    publishedTags.includes('v1.0.0'),
    `expected published tag v1.0.0 in [${publishedTags.join(', ')}]`,
  );

  const scratch = mkdtempSync(join(makeHost(t).root, 'tag-imports-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  for (const tag of publishedTags) {
    const tagged = await readTaggedSetupFiles(tag, scratch);
    const files: Record<string, string> = {
      ...NODE_BASE,
      'temrax.config.json': tagged.config,
      'AGENTS.md': `<!-- temrax:start -->\n\n${tagged.procedure}\n<!-- temrax:end -->\n`,
      'CLAUDE.md': '@AGENTS.md\n',
      '.claude/settings.json': tagged.claudeSettings,
      ...Object.fromEntries(tagged.skills.map((entry) => [entry.name, entry.text])),
    };

    for (const eol of ['\n', '\r\n'] as const) {
      const label = `${tag} (${eol === '\r\n' ? 'CRLF' : 'LF'})`;
      const repo = makeProject(t, files, eol);
      const upgrade = await repo.init();
      assert.equal(upgrade.exit, EXIT.passed, `${label}: ${JSON.stringify(upgrade.answer)}`);
      for (const expected of [
        'temrax.config.json',
        'AGENTS.md',
        'CLAUDE.md',
        '.claude/settings.json',
        ...skillFiles.map((entry) => entry.name),
      ]) {
        assert.ok(existsSync(join(repo.folder, expected)), `${label}: missing ${expected}`);
      }
      // Repeat init after upgrade must be a clean no-op.
      const repeat = await repo.init();
      assert.equal(repeat.exit, EXIT.passed, `${label} repeat: ${JSON.stringify(repeat.answer)}`);
      assert.deepEqual(repeat.answer.changed, [], `${label} repeat must change nothing`);
    }

    // Editing the tag's AGENTS.md block must still refuse upgrade with init_conflict.
    const editedAgents = `<!-- temrax:start -->\n\n${tagged.procedure}\nCustom local rule.\n<!-- temrax:end -->\n`;
    const editedRepo = makeProject(t, { ...files, 'AGENTS.md': editedAgents });
    const refused = await editedRepo.init();
    assert.deepEqual(
      [refused.exit, refused.answer.refusal],
      [EXIT.refused, 'init_conflict'],
      `${tag}: edited AGENTS.md must refuse`,
    );
    assert.equal(readFileSync(join(editedRepo.folder, 'AGENTS.md'), 'utf8'), editedAgents);
  }
});
