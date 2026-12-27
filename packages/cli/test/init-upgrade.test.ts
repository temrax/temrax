// Upgrade tests for `temrax init`: untouched generated files from earlier published versions
// (from v1.0.0 onward, pinned as fixtures so tagless CI checkouts test them too, and cross-checked
// against Git tags when present) and from the previous `main` skill templates must renew cleanly
// without `init_conflict`, while any edited file stays refused and untouched.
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

interface ReleaseSetupFiles {
  readonly version: string;
  readonly procedure: string;
  readonly skills: readonly { readonly name: string; readonly text: string }[];
  readonly config: string;
  readonly claudeSettings: string;
}

const makeReleaseConfig = (schemaVersion: number): string =>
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

const makeClaudeSettings = (deny: readonly string[]): string =>
  JSON.stringify({ permissions: { deny } }, null, 2) + '\n';

const V1_0_0_PROCEDURE = `## SHIP

A single user's setup or delivery request authorizes the corresponding steps without another question.
For setup, inspect the generated files. Commit and push only those files to unprotected main.
Otherwise use normal review. Never change protections.

Work on one delivery in a separate Git worktree and branch. Keep the main checkout clean.
Open a draft pull request with the package ID first in the title. For one user, the pull
request is the order. In a team, start with the authorized contract.

State who needs the change and how to tell it works. Check existing behavior first.
Test a refusal and the matching valid case. For a protective function, derive the expected
answer independently. Make the smallest change that satisfies the order. Run the affected
tests. Keep credentials, private files and host paths out of changes and public messages.

When ready, push the branch and mark the pull request ready.
For one user on GitHub, include current main. Install locked dependencies.
For Python, activate a trusted external \`venv --copies\` with pytest.
Any \`TEMRAX_PYTHON\` must name its regular interpreter file.
From the clean head checkout root run \`temrax deliver\` from a trusted external installation.
With no local copy, use \`npx temrax deliver\`. Delivery checks required reviews.
Only if delivery reports \`assignment_missing\` for a review role, use \`temrax review run\`
with a fresh read-only reviewer from a different family than the authors.
Fix blockers and majors, then retry delivery. Limit any follow-up to those fixes.
List minors in the pull request. Obtain any required acceptance for this head.
Teams follow the configured approval and queue rules.
Stop on any other refusal. If the base or head changes, refresh both and verify again.
Watch the merge and the checks on main. Fix or revert a broken delivery before shipping more.

A QA plan's expected values are the oracle.

## Owner decisions

Ask before spending beyond the agreed budget, releasing, tagging, changing visibility or
protection stages, using an emergency path, adopting outside code or changing a licence.
Ask before adding a dependency unless its licence is clearly compatible. Never bypass checks.

## SPEC

For a broad request, start with the intended outcome and the existing work at a named base.
List each package's ID, user, usable result, acceptance check, prerequisite, source and
boundary or open decision. Account for every promise through a package, demonstrated
behavior or a visible remainder. For “all”, name the set, coverage, exceptions and remaining
work. Recommend the first usable delivery or explain what blocks it. Clarify intent before
changing scope.

For rows touching a protective function or public contract, name the protective goal or mark it open, and keep acceptance falsifiable.

## DEFINE

For a public contract or a protective function, write the observable acceptance in the draft
before building. Include the refusal and its valid counterpart. Start here directly when the
order is already clear.
If the change touches a \`qa.required\` path, run \`temrax qa\` on the draft before building and build tests to its plan.`;

const V1_0_0_DENY = [
  'Read(./.env*)',
  'Read(**/.env*)',
  'Read(**/*.pem)',
  'Read(**/*.key)',
  'Read(**/*.p12)',
  'Read(**/*.pfx)',
  'Read(**/id_rsa*)',
  'Read(**/id_ecdsa*)',
  'Read(**/id_ed25519*)',
  'Read(**/auth.json)',
  'Read(./.local/**)',
  'Read(**/.local/**)',
] as const;

// Pinned setup files for published releases so fresh tagless checkouts (for example CI clones
// without tags) still guard upgrades from every published version.
const PUBLISHED_RELEASES: readonly ReleaseSetupFiles[] = [
  {
    version: 'v1.0.0',
    procedure: V1_0_0_PROCEDURE,
    skills: [],
    config: makeReleaseConfig(7),
    claudeSettings: makeClaudeSettings(V1_0_0_DENY),
  },
];

const tryGitInRepo = (args: readonly string[]): string | null => {
  try {
    return execFileSync('git', ['-C', REPO_ROOT, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
};

const tryGitShow = (ref: string, path: string): string | null =>
  tryGitInRepo(['show', `${ref}:${path}`]);

/** Loads standalone string exports (`procedure`, `skillFiles`) from a tagged Git revision. */
async function readTaggedSetupFiles(tag: string, scratch: string): Promise<ReleaseSetupFiles> {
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

  return {
    version: tag,
    procedure: procMod.procedure,
    skills,
    config: makeReleaseConfig(schemaVersion),
    claudeSettings: makeClaudeSettings(deny),
  };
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

  // Exact pre-#502 `main` SHIP skill text (`main` instead of `the default branch`, before V1.52 image lines).
  const oldShipFiles: Record<string, string> = {};
  for (const entry of skillFiles) {
    oldShipFiles[entry.name] = entry.name.includes('temrax-ship/SKILL.md')
      ? entry.text
          .replace(
            '\n\nUse `temrax image check --image <file> --expect <claim>` for a visible risk that assertions cannot cover.\nFor a QA image demand, have the test record the exact claim and run `temrax image check --from-tests` after verification.',
            '',
          )
          .replace(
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

  // An edited SHIP skill file (even a single byte changed) must still be refused with
  // init_conflict and remain byte-for-byte untouched.
  for (const editedPath of shipPaths) {
    for (const editedContent of [
      oldShipFiles[editedPath]! + ' ',
      oldShipFiles[editedPath]! + '\nCustom team note.\n',
    ]) {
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
  }
});

test('Class guard: temrax init upgrades untouched files from every published release (v1.0.0 onward) cleanly', async (t) => {
  const releases = new Map<string, ReleaseSetupFiles>(
    PUBLISHED_RELEASES.map((release) => [release.version, release]),
  );

  // When Git release tags are present locally, verify each pinned fixture matches its tag exactly
  // and also exercise any newer published tags present in the repository; report as skipped when
  // no published v* tags exist in this clone (F7 / E5).
  const localTags = (tryGitInRepo(['tag', '--list', 'v*', '--sort=v:refname']) ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((tag) => PUBLISHED_TAG.test(tag));

  await t.test('local release tags match pinned fixtures', async (sub) => {
    if (localTags.length === 0) {
      sub.skip('no published v* Git tags present in this clone');
      return;
    }
    const scratch = mkdtempSync(join(makeHost(sub).root, 'tag-imports-'));
    sub.after(() => rmSync(scratch, { recursive: true, force: true }));
    for (const tag of localTags) {
      const tagged = await readTaggedSetupFiles(tag, scratch);
      const pinned = releases.get(tag);
      if (pinned !== undefined) {
        assert.deepEqual(pinned, tagged, `pinned fixture for ${tag} drifted from Git tag`);
      } else {
        releases.set(tag, tagged);
      }
    }
  });

  for (const [version, release] of releases) {
    const files: Record<string, string> = {
      ...NODE_BASE,
      'temrax.config.json': release.config,
      'AGENTS.md': `<!-- temrax:start -->\n\n${release.procedure}\n<!-- temrax:end -->\n`,
      'CLAUDE.md': '@AGENTS.md\n',
      '.claude/settings.json': release.claudeSettings,
      ...Object.fromEntries(release.skills.map((entry) => [entry.name, entry.text])),
    };

    for (const eol of ['\n', '\r\n'] as const) {
      const label = `${version} (${eol === '\r\n' ? 'CRLF' : 'LF'})`;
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

    // Editing the release's AGENTS.md block must still refuse upgrade with init_conflict.
    const editedAgents = `<!-- temrax:start -->\n\n${release.procedure}\nCustom local rule.\n<!-- temrax:end -->\n`;
    const editedRepo = makeProject(t, { ...files, 'AGENTS.md': editedAgents });
    const refused = await editedRepo.init();
    assert.deepEqual(
      [refused.exit, refused.answer.refusal],
      [EXIT.refused, 'init_conflict'],
      `${version}: edited AGENTS.md must refuse`,
    );
    assert.equal(readFileSync(join(editedRepo.folder, 'AGENTS.md'), 'utf8'), editedAgents);
  }
});
