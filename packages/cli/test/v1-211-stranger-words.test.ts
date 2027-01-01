// V1.211: copyable npx invocation in CLI advice and .gitignore named in init's final line.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { temraxCommand, temraxInvocation } from '../src/cli-name.ts';
import { baseCure, cures } from '../src/cures.ts';
import { baseBranchMessage, diagnoseCheckoutRefusal, submoduleNote } from '../src/init-advice.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { makeHost } from './support/world.ts';

const packageVersion = (
  JSON.parse(readFileSync(new URL(import.meta.resolve('../package.json')), 'utf8')) as {
    readonly version: string;
  }
).version;

function withNpxArgv(t: test.TestContext, path: string): void {
  const original = process.argv[1];
  process.argv[1] = path;
  t.after(() => {
    if (original === undefined) process.argv.splice(1, 1);
    else process.argv[1] = original;
  });
}

test('V1.211 (1): advice across cures, init-advice, init, and observe prints npx temrax@<version> when started from _npx and bare temrax otherwise', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repo = join(root, 'demo');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  writeFileSync(join(repo, 'package.json'), '{"scripts":{"test":"node --test"}}\n');
  writeFileSync(join(repo, 'demo.test.js'), "import 'node:test';\n");
  git(repo, ['add', '--all']);
  git(repo, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Initial',
  ]);

  const verifiedSample = {
    repository: 'owner/repo',
    id: 1,
    target: 'develop',
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    merge: 'gh pr merge 1 --repo owner/repo --squash --match-head-commit ' + 'b'.repeat(40),
    asks: [{ name: 'pull_request' }],
    shape: { commits: 1, hasMerge: false },
    folder: null,
  } as const;

  // Outside _npx: bare temrax command is preserved everywhere.
  assert.match(cures.verified(verifiedSample), /\btemrax deliver\b/u);
  assert.doesNotMatch(cures.verified(verifiedSample), /\bnpx temrax@/u);
  assert.match(
    baseCure('configuration_refused', { code: 'source_unavailable' })!,
    /\btemrax init\b/u,
  );
  assert.match(baseBranchMessage('feature', 'main'), /"temrax init"/u);

  // Inside npm's _npx cache folder (both POSIX and Windows separators): prints npx temrax@<version>.
  const expectedPrefix = `npx temrax@${packageVersion}`;
  const nonRepo = join(root, 'outside');
  mkdirSync(nonRepo, { recursive: true });
  t.mock.method(process, 'cwd', () => nonRepo);
  for (const npxPath of [
    '/tmp/npm-cache/_npx/a1b2c3d4/node_modules/.bin/temrax',
    'npm-cache\\_npx\\a1b2c3d4\\node_modules\\temrax\\dist\\main.js',
  ]) {
    withNpxArgv(t, npxPath);
    assert.ok(cures.noChange.startsWith(`Run "${expectedPrefix} verify check"`));
    const verifiedHint = cures.verified(verifiedSample);
    assert.ok(verifiedHint.includes(`${expectedPrefix} deliver`), verifiedHint);
    assert.ok(
      cures.closedLookupFailed('feature', 'main', false).includes(`"${expectedPrefix} deliver"`),
    );
    assert.ok(
      baseCure('configuration_refused', { code: 'source_unavailable' })!.includes(
        `${expectedPrefix} init`,
      ),
    );
    assert.ok(baseBranchMessage('feature', 'main').includes(`"${expectedPrefix} init"`));
    assert.ok(submoduleNote(['sub']).includes(`"${expectedPrefix} verify run"`));
    assert.ok(
      diagnoseCheckoutRefusal(host, nonRepo, 'fallback').includes(`"${expectedPrefix} init"`),
    );
    // Live CLI observe refusal outside a repo uses the npx invocation too.
    const observeExit = await run(['observe'], {
      ...host,
      environment: { ...host.environment },
    });
    assert.equal(observeExit, EXIT.refused);
    const observeJson = JSON.parse(lines.at(-1)!);
    assert.ok(
      String(observeJson.message).includes(`${expectedPrefix} observe`),
      JSON.stringify(observeJson),
    );
  }
});

test('V1.211 (4): init final line names .gitignore when init changed it and omits .gitignore when unchanged', async (t) => {
  const { root, host, lines } = makeHost(t);
  const shown: string[] = [];
  const client = {
    ...host,
    terminal: () => ({ show: (line: string) => shown.push(line), ask: async () => '' }),
  };

  // Case A: fresh repo without .gitignore -> init writes .gitignore and names it in the final line.
  const repoA = join(root, 'writes-gitignore');
  mkdirSync(repoA);
  git(repoA, ['init', '--quiet', '--initial-branch', 'main']);
  writeFileSync(join(repoA, 'package.json'), '{"scripts":{"test":"node --test"}}\n');
  writeFileSync(join(repoA, 'a.test.js'), "import 'node:test';\n");
  git(repoA, ['add', '--all']);
  git(repoA, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Initial',
  ]);
  const exitA = await run(['init', '--repository', repoA], client);
  assert.equal(exitA, EXIT.passed, lines.at(-1));
  const jsonA = JSON.parse(lines.at(-1)!);
  assert.ok(jsonA.changed.includes('.gitignore'), JSON.stringify(jsonA));
  assert.match(
    shown.join('\n'),
    /Next, review the setup files and \.gitignore with your client before committing them\./u,
  );

  // Case B: repo whose .gitignore already ignores **/.claude/settings.local.json -> init does NOT change .gitignore and keeps the shorter final line.
  shown.length = 0;
  const repoB = join(root, 'unchanged-gitignore');
  mkdirSync(repoB);
  git(repoB, ['init', '--quiet', '--initial-branch', 'main']);
  writeFileSync(join(repoB, 'package.json'), '{"scripts":{"test":"node --test"}}\n');
  writeFileSync(join(repoB, 'b.test.js'), "import 'node:test';\n");
  writeFileSync(join(repoB, '.gitignore'), '**/.claude/settings.local.json\n');
  git(repoB, ['add', '--all']);
  git(repoB, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Initial with gitignore already ready',
  ]);
  const exitB = await run(['init', '--repository', repoB], client);
  assert.equal(exitB, EXIT.passed, lines.at(-1));
  const jsonB = JSON.parse(lines.at(-1)!);
  assert.ok(!jsonB.changed.includes('.gitignore'), JSON.stringify(jsonB));
  assert.match(
    shown.join('\n'),
    /Next, review the setup files with your client before committing them\./u,
  );
});

test('V1.211 (1): published dist/src layout under _npx resolves package.json at package root', (t) => {
  const { root } = makeHost(t);
  const manifest = JSON.stringify({ name: 'temrax', version: '1.2.3' }) + '\n';

  // 1. Normal installed dist/src layout (not under _npx) stays bare `temrax`.
  const normalPkg = join(root, 'installed', 'temrax');
  mkdirSync(join(normalPkg, 'dist', 'src'), { recursive: true });
  writeFileSync(join(normalPkg, 'package.json'), manifest);
  const normalModule = join(normalPkg, 'dist', 'src', 'cli-name.js');
  assert.equal(temraxInvocation(normalModule, normalModule), 'temrax');
  assert.equal(temraxCommand('init', normalModule, normalModule), 'temrax init');

  // 2. Source layout under _npx (`<pkg>/src/cli-name.ts` -> `../package.json`).
  const npxSrcPkg = join(root, 'cache', '_npx', 'src123', 'node_modules', 'temrax');
  mkdirSync(join(npxSrcPkg, 'src'), { recursive: true });
  writeFileSync(join(npxSrcPkg, 'package.json'), manifest);
  const npxSrcModule = join(npxSrcPkg, 'src', 'cli-name.ts');
  assert.equal(temraxInvocation(npxSrcModule, npxSrcModule), 'npx temrax@1.2.3');
  assert.equal(temraxCommand('init', npxSrcModule, npxSrcModule), 'npx temrax@1.2.3 init');

  // 3. Packed published layout under _npx (`<pkg>/dist/src/cli-name.js` -> `../../package.json`, no dist/package.json).
  const npxDistPkg = join(root, 'cache', '_npx', 'dist456', 'node_modules', 'temrax');
  mkdirSync(join(npxDistPkg, 'dist', 'src'), { recursive: true });
  writeFileSync(join(npxDistPkg, 'package.json'), manifest);
  const npxDistModule = join(npxDistPkg, 'dist', 'src', 'cli-name.js');
  assert.equal(temraxInvocation(npxDistModule, npxDistModule), 'npx temrax@1.2.3');
  assert.equal(temraxCommand('init', npxDistModule, npxDistModule), 'npx temrax@1.2.3 init');
});
