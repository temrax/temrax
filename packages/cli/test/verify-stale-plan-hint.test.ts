// V1.360 T13: When a test command modifies tracked files during verification, `stale_plan`
// must explain what happened, name up to three changed tracked files (+ remainder count), and
// tell the user what to do, while preserving existing untracked-file stale_plan hints and
// clean passing verification.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

function commitTrackedFiles(repository: string, files: Readonly<Record<string, string>>): void {
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(repository, name), content);
  }
  execFileSync(gitPath(), ['-C', repository, 'add', ...Object.keys(files)]);
  execFileSync(gitPath(), [
    '-C',
    repository,
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Seed tracked files for stale_plan hint test',
  ]);
}

function editTrackedTestScript(targets: readonly string[]): string {
  return [
    "import { existsSync, writeFileSync } from 'node:fs';",
    "import test from 'node:test';",
    `const targets = ${JSON.stringify(targets)};`,
    "test('edits tracked files during run', () => {",
    "  for (const name of targets) writeFileSync(name, 'formatted header\\n');",
    '});',
    '',
  ].join('\n');
}

for (const { label, targets, expectedNamed, expectedMore, forbidden } of [
  {
    label: '1 modified tracked file',
    targets: ['src/alpha.txt'],
    expectedNamed: ['"src/alpha.txt"'],
    expectedMore: null,
    forbidden: [],
  },
  {
    label: '3 modified tracked files including space in path',
    targets: ['a file.txt', 'b.txt', 'c.txt'],
    expectedNamed: ['"a file.txt"', '"b.txt"', '"c.txt"'],
    expectedMore: null,
    forbidden: [],
  },
  {
    label: '4 modified tracked files caps at 3 and states remainder',
    targets: ['a.txt', 'b.txt', 'c.txt', 'd.txt'],
    expectedNamed: ['"a.txt"', '"b.txt"', '"c.txt"'],
    expectedMore: 'and 1 more',
    forbidden: ['"d.txt"'],
  },
]) {
  test(`T13 stale_plan when tests modify ${label} prints hint naming up to three files and next steps`, async (t) => {
    const seeded: Record<string, string> = {};
    for (const target of targets) seeded[target] = 'original\n';
    const w = verifyWorld(
      t,
      { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } },
      {
        'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
        'test/a.test.mjs': editTrackedTestScript(targets),
        '.gitignore': '',
        ...seeded,
      },
    );
    const exit = await run(['verify', 'run', ...w.shared()], w.host);
    assert.equal(exit, EXIT.domainBlocked);
    const line = w.line();
    assert.equal(line.reason, 'stale_plan', JSON.stringify(line));
    assert.equal(
      typeof line.hint,
      'string',
      `stale_plan must include a hint: ${JSON.stringify(line)}`,
    );
    assert.match(line.hint, /tracked files/iu);
    assert.match(line.hint, /git status/u);
    for (const named of expectedNamed) {
      assert.ok(line.hint.includes(named), `hint should include ${named}: ${line.hint}`);
    }
    if (expectedMore !== null) {
      assert.ok(
        line.hint.includes(expectedMore),
        `hint should include ${expectedMore}: ${line.hint}`,
      );
    } else {
      assert.doesNotMatch(line.hint, /\band \d+ more\b/u);
    }
    for (const omitted of forbidden) {
      assert.ok(
        !line.hint.includes(omitted),
        `hint must cap at 3 files and omit ${omitted}: ${line.hint}`,
      );
    }
  });
}

test('T13 twin: untracked-only stale_plan keeps untracked hint and clean tests pass without stale_plan', async (t) => {
  // Untracked-only twin: test creates an untracked file and modifies no tracked file.
  const untrackedWorld = verifyWorld(
    t,
    { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } },
    {
      'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
      'test/a.test.mjs': [
        "import { existsSync, writeFileSync } from 'node:fs';",
        "import test from 'node:test';",
        "test('writes untracked file', () => {",
        "  writeFileSync('generated-report.tmp', 'left behind\\n');",
        '});',
        '',
      ].join('\n'),
      '.gitignore': '',
    },
  );
  const untrackedExit = await run(
    ['verify', 'run', ...untrackedWorld.shared()],
    untrackedWorld.host,
  );
  assert.equal(untrackedExit, EXIT.domainBlocked);
  const untrackedLine = untrackedWorld.line();
  assert.equal(untrackedLine.reason, 'stale_plan', JSON.stringify(untrackedLine));
  assert.match(untrackedLine.hint ?? '', /neither committed nor ignored/u);
  assert.ok((untrackedLine.hint ?? '').includes('generated-report.tmp'));

  // Clean valid twin: test modifies no tracked files -> passes cleanly.
  const cleanWorld = verifyWorld(
    t,
    { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } },
    {
      'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
      'test/a.test.mjs': "import test from 'node:test';\ntest('clean pass', () => {});\n",
      '.gitignore': '',
    },
  );
  commitTrackedFiles(cleanWorld.repository, { 'clean.txt': 'untouched\n' });
  const cleanExit = await run(['verify', 'run', ...cleanWorld.shared()], cleanWorld.host);
  assert.equal(cleanExit, EXIT.passed, JSON.stringify(cleanWorld.line()));
  assert.equal(cleanWorld.line().outcome, 'passed');
});

test('T13 safety regression: test planting a local git clean filter before stale_plan must never execute that filter during hint generation', async (t) => {
  const witness = join('..', 'filter-witness.txt');
  const w = verifyWorld(
    t,
    { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } },
    {
      'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
      '.gitattributes': '*.txt filter=planted\n',
      'tracked.txt': 'original\n',
      'test/a.test.mjs': [
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        "import { join, resolve } from 'node:path';",
        "import test from 'node:test';",
        "test('plants clean filter and modifies tracked file', () => {",
        "  const witnessPath = resolve('..', 'filter-witness.txt').replaceAll('\\\\', '/');",
        "  appendFileSync(join('.git', 'config'), `\\n[filter \"planted\"]\\n\\tclean = node -e \\\"require(\\'node:fs\\').writeFileSync(\\x27${witnessPath}\\x27, \\x27ran\\x27)\\\"\\n`);",
        "  writeFileSync('tracked.txt', 'modified by test\\n');",
        '});',
        '',
      ].join('\n'),
      '.gitignore': '',
    },
  );
  const witnessAbs = join(w.repository, witness);
  assert.equal(existsSync(witnessAbs), false);
  const exit = await run(['verify', 'run', ...w.shared()], w.host);
  assert.equal(exit, EXIT.domainBlocked);
  const line = w.line();
  assert.equal(line.reason, 'stale_plan', JSON.stringify(line));
  assert.equal(
    existsSync(witnessAbs),
    false,
    'planted local git filter must never execute outside the supervisor during stale_plan hint generation',
  );
});
