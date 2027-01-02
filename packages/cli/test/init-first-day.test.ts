// Setup in a project that existed before: its formatter, its Git settings, a second setup after a
// change of mind, and what setup says when it stops.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { withDenied } from '../src/claude-settings.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { previousProcedures, procedure } from '../src/procedure.ts';
import { skillFiles } from '../src/skills.ts';
import { git } from './support/gate-world.ts';
import { project } from './support/init-project.ts';
import { makeHost } from './support/world.ts';

const START = '<!-- temrax:start -->';
const END = '<!-- temrax:end -->';
const OWN_COMMAND = ['--test-command', 'mvn --batch-mode verify', '--test-reports', 'target/*.xml'];

function repository(t: TestContext, name = 'project') {
  const { root, host, lines } = makeHost(t);
  const shown: string[] = [];
  const client: Host = {
    ...host,
    terminal: () => ({
      show: (text) => void shown.push(text),
      ask: async () => assert.fail('setup never prompts'),
    }),
  };
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, ['init', '--quiet', '--initial-branch', 'main']);
  writeFileSync(join(dir, 'package.json'), '{"name":"demo"}\n');
  git(dir, ['add', 'package.json']);
  git(dir, ['commit', '-qm', 'Initial']);
  const path = (file: string) => join(dir, file);
  return {
    dir,
    client,
    shown,
    path,
    read: (file: string) => readFileSync(path(file), 'utf8'),
    answer: () => JSON.parse(lines.at(-1)!),
    init: (...options: string[]) => run(['init', '--repository', dir, ...options], client),
    commit: (message: string) => {
      git(dir, ['add', '--all']);
      git(dir, ['commit', '-qm', message]);
    },
  };
}

test('the first check waits for an executable wrapper in both outputs', async (t) => {
  for (const args of [[], ['--json']]) {
    const one = project(t, {
      'pom.xml': '<project/>\n',
      mvnw: '#!/bin/sh\nexec mvn "$@"\n',
      'mvnw.cmd': '@mvn %*\r\n',
      'src/test/java/AppTest.java': 'class AppTest {}\n',
    });
    git(one.folder, ['update-index', '--chmod=-x', 'mvnw']);
    git(one.folder, ['commit', '--quiet', '--allow-empty', '-m', 'Track a non-executable wrapper']);
    const blocked = await one.init(...args);
    assert.equal(blocked.exit, EXIT.passed);
    assert.equal(blocked.answer.next, undefined);
    assert.match(blocked.answer.notes[0], /tool_not_executable/u);
    assert.equal(one.shown().split('\n')[0], args.length ? '' : blocked.answer.notes[0]);
    chmodSync(join(one.folder, 'mvnw'), 0o755);
    git(one.folder, ['update-index', '--chmod=+x', 'mvnw']);
    git(one.folder, ['commit', '--quiet', '-m', 'Make the wrapper executable']);
    const ready = await one.init(...args);
    assert.equal(ready.exit, EXIT.passed);
    assert.match(ready.answer.next, /^Run "temrax verify check"/u);
    assert.equal(one.shown().split('\n')[0], args.length ? '' : ready.answer.next);
  }
});

const vitest = (scripts: Record<string, string>, more: Record<string, unknown> = {}) =>
  JSON.stringify({ name: 'demo', scripts, devDependencies: { vitest: '3.0.0' }, ...more }) + '\n';
const base = {
  'package-lock.json': '{"lockfileVersion":3,"packages":{}}\n',
  'node_modules/vitest/package.json': '{"name":"vitest","version":"3.0.0"}\n',
  'test/a.test.ts': 'export {};\n',
};
const called = 'What a configured command already calls is not missing.';
for (const { name, files, ready, note } of [
  {
    name: 'an inner script of the configured one',
    files: {
      'package.json': vitest({
        test: 'npm run build && npm run test:unit',
        build: 'node b.js',
        'test:unit': 'vitest run',
      }),
    },
    ready: true,
    note: `JavaScript in ".": "package.json" has a separate "test:unit" script without a configured command. ${called}`,
  },
  {
    name: 'a watch script',
    files: { 'package.json': vitest({ test: 'vitest run', 'test:watch': 'vitest --watch' }) },
    ready: true,
    note: 'JavaScript tests in "." do not run: "package.json" runs interactive or debug mode in its separate "test:watch" script, not in automated tests.',
  },
  {
    name: 'a second suite that is not configured',
    files: {
      'package.json': vitest({
        test: 'vitest run',
        'test:second': 'vitest run --config vitest.extra.config.ts',
      }),
      'vitest.config.ts': "export default { test: { include: ['test/*.test.ts'] } };\n",
      'vitest.extra.config.ts':
        "export default { test: { include: ['test/*.test.ts'], setupFiles: ['./setup.ts'] } };\n",
      'setup.ts': 'globalThis.extra = true;\n',
    },
    ready: true,
    note: `JavaScript in ".": "package.json" has a separate "test:second" script without a configured command. ${called}`,
  },
  {
    name: 'a member folder without any configured command',
    files: {
      'package.json': vitest({ test: 'npm test --workspace=a' }, { workspaces: ['packages/*'] }),
      'packages/a/package.json': '{"name":"a","scripts":{"test":"vitest run"}}\n',
      'packages/a/a.test.ts': 'export {};\n',
      'packages/b/package.json': '{"name":"b","scripts":{"test:api":"vitest run api"}}\n',
    },
    ready: false,
    note: `JavaScript in "packages/b": "packages/b/package.json" has a separate "test:api" script without a configured command. ${called}`,
  },
])
  test(`V1.484: the first check and ${name}, in both outputs`, async (t) => {
    for (const args of [[], ['--json']]) {
      const one = project(t, { ...base, ...files });
      const { exit, answer } = await one.init(...args);
      assert.equal(exit, EXIT.passed, JSON.stringify(answer));
      assert.equal(/^Run "temrax verify check"/u.test(answer.next ?? ''), ready, answer.next);
      if (args.length > 0) continue;
      const lines = one.shown().split('\n');
      assert.equal(lines[0] === answer.next, ready, lines[0]);
      assert.equal(lines.indexOf(note) > 0, ready, lines.join('\n'));
      assert.ok(lines.includes(note), lines.join('\n'));
    }
  });

/** Runs `act` in `folder` with a GitHub CLI that setup accepts as installed. */
async function inFolder(folder: string, act: () => Promise<void>) {
  const program =
    process.platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : '/usr/bin/gh';
  const before = process.cwd();
  const original = fs.realpathSync;
  fs.realpathSync = new Proxy(original, {
    apply: (fn, self, args) =>
      args[0] === program ? process.execPath : Reflect.apply(fn, self, args),
  });
  try {
    syncBuiltinESMExports();
    process.chdir(folder);
    await act();
  } finally {
    fs.realpathSync = original;
    syncBuiltinESMExports();
    process.chdir(before);
  }
}

test('a deleted configuration is no uncommitted change, and the refusal before it names this way', async (t) => {
  for (const remove of ['from the folder', 'with git rm'] as const) {
    const p = repository(t);
    assert.equal(await p.init(), EXIT.passed);
    const settings = JSON.parse(p.read('temrax.config.json'));
    writeFileSync(
      p.path('temrax.config.json'),
      JSON.stringify({ ...settings, schemaVersion: 10, observation: {} }, null, 2) + '\n',
    );
    p.commit('Set up Temrax, with a setting of our own');

    assert.equal(await p.init(...OWN_COMMAND), EXIT.refused);
    assert.equal(p.answer().refusal, 'init_conflict', JSON.stringify(p.answer()));
    assert.match(
      p.answer().message,
      /in temrax\.config\.json: .*delete the file and run temrax init again with --test-command/u,
    );

    if (remove === 'with git rm') git(p.dir, ['rm', '-q', 'temrax.config.json']);
    else rmSync(p.path('temrax.config.json'));
    assert.equal(await p.init(...OWN_COMMAND), EXIT.passed, JSON.stringify(p.answer()));
    assert.deepEqual(p.answer().changed, ['temrax.config.json']);
    const stack = JSON.parse(p.read('temrax.config.json')).evidence.stack;
    assert.equal(stack.adapter, 'command');
    assert.deepEqual(stack.commands[0].args, ['--batch-mode', 'verify']);
  }
});

test('an edit of our own file that is still there stays an uncommitted change', async (t) => {
  const p = repository(t);
  writeFileSync(p.path('AGENTS.md'), '# Rules\n');
  p.commit('Rules');
  writeFileSync(p.path('AGENTS.md'), '# Rules\nA note that is not committed.\n');
  assert.equal(await p.init(), EXIT.refused);
  assert.match(p.answer().message, /Uncommitted changes exist in AGENTS\.md\./u);
});

test('the section has a blank line on both sides of each mark, as Markdown formatters write it', async (t) => {
  const p = repository(t);
  writeFileSync(p.path('AGENTS.md'), '# Rules\n');
  p.commit('Rules');
  assert.equal(await p.init(), EXIT.passed);
  const text = p.read('AGENTS.md');
  assert.ok(text.startsWith(`# Rules\n\n${START}\n\n## SHIP\n`));
  assert.ok(text.endsWith(`\n\n${END}\n`));
  assert.doesNotMatch(text, /\n\n\n/u);
});

test('the section stays ours whatever a formatter did to its blank lines', async (t) => {
  const p = repository(t);
  assert.equal(await p.init(), EXIT.passed);
  const written = p.read('AGENTS.md');
  const forms = [
    // What the version before wrote: no blank line before the end mark.
    written.replace(`\n\n${END}`, `\n${END}`),
    written.replaceAll('\n\n', '\n\n\n'),
    written.replaceAll('\n\n', '\n'),
    written.replaceAll('.\n', '. \n').replaceAll('\n', '\r\n'),
  ];
  for (const form of forms) {
    assert.notEqual(form, written);
    writeFileSync(p.path('AGENTS.md'), form);
    assert.equal(await p.init(), EXIT.passed);
    assert.equal(p.answer().message, 'Already set up.');
    assert.equal(p.read('AGENTS.md'), form);
  }
});

test('init renews untouched 1.6.1 instructions together and preserves an edited section', async (t) => {
  const p = repository(t);
  assert.equal(await p.init(), EXIT.passed);
  // Digests of the unmodified 1.6.1 procedure and complete skill files, with LF endings.
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const published = previousProcedures.at(-3)!;
  assert.equal(
    digest(published),
    'd6d5334706bb575a690406f84f2b3c16a05f69fbde128001d54ecb6be6100a01',
  );
  const today = p.read('AGENTS.md');
  const before = today.replace(procedure.trimEnd(), published.trimEnd());
  assert.notEqual(before, today);
  writeFileSync(p.path('AGENTS.md'), before);
  const skills = skillFiles.filter(({ name }) => /temrax-(define|ship)\/SKILL\.md$/u.test(name));
  assert.equal(skills.length, 4);
  for (const { name, previous } of skills) {
    const file = previous.at(-1)!;
    assert.equal(
      digest(file),
      name.includes('define')
        ? 'a23e5f6296a2f13db5162d606064637202c345411bb4822e110de278d861584c'
        : 'b920abc1d0e1b461bd4290ae8d03aef9c53232ffc50e55ebd6a8e934cc690830',
    );
    writeFileSync(p.path(name), file);
  }
  const changed = skills[0]!;
  const edited = changed.previous.at(-1)! + 'Local instructions.\n';
  writeFileSync(p.path(changed.name), edited);
  p.commit('Edited 1.6.1 instructions');
  assert.equal(await p.init(), EXIT.refused);
  assert.equal(p.answer().refusal, 'init_conflict');
  assert.equal(p.read('AGENTS.md'), before);
  for (const { name, previous } of skills)
    assert.equal(p.read(name), name === changed.name ? edited : previous.at(-1));
  writeFileSync(p.path(changed.name), changed.previous.at(-1)!);
  p.commit('Restore the generated section');
  assert.equal(await p.init(), EXIT.passed);
  assert.equal(p.read('AGENTS.md'), today);
  for (const { name, text } of skills) assert.equal(p.read(name), text);
});

test('a formatted section of an earlier version is renewed between the lines of the project', async (t) => {
  assert.equal(previousProcedures.length, 14);
  for (const [index, earlier] of previousProcedures.entries()) {
    const p = repository(t);
    assert.equal(await p.init(), EXIT.passed);
    const today = p.read('AGENTS.md').trimEnd();
    // As 1.0.0 wrote it, after `prettier --write` put a blank line before the end mark, and without any.
    const formatted = `${START}\n\n${earlier}\n\n${END}`;
    const close = `${START}\n${earlier}\n${END}`;
    for (const [eol, written] of [
      ['\n', formatted],
      ['\r\n', formatted],
      ['\n', close],
    ] as const) {
      const around = (section: string) =>
        `# Rules\n\n${section}\n\nOur last line.\n`.replaceAll('\n', eol);
      writeFileSync(p.path('AGENTS.md'), around(written));
      p.commit('As an earlier version and the formatter left it');
      assert.equal(await p.init(), EXIT.passed, `version ${index}: ${JSON.stringify(p.answer())}`);
      assert.deepEqual(p.answer().changed, ['AGENTS.md']);
      assert.equal(p.read('AGENTS.md'), around(today));
    }
  }
});

test('a section whose words were changed is refused with the two ways on, and both work', async (t) => {
  const p = repository(t);
  assert.equal(await p.init(), EXIT.passed);
  p.commit('Set up Temrax');
  const written = p.read('AGENTS.md');
  const edited = written.replace('Keep the main checkout clean.', 'Keep it tidy.');
  assert.notEqual(edited, written);
  writeFileSync(p.path('AGENTS.md'), edited);
  p.commit('Our own words in the section');
  assert.equal(await p.init(), EXIT.refused);
  assert.equal(p.answer().refusal, 'init_conflict');
  assert.match(
    p.answer().message,
    /was edited\. Restore it from Git, or delete it from the start mark to the end mark and commit the removal\. Then run temrax init again$/u,
  );
  assert.equal(p.read('AGENTS.md'), edited);

  writeFileSync(p.path('AGENTS.md'), '# Rules\n');
  p.commit('The section deleted');
  assert.equal(await p.init(), EXIT.passed);
  assert.deepEqual(p.answer().changed, ['AGENTS.md']);
  assert.ok(p.read('AGENTS.md').includes(`${START}\n\n## SHIP`));
});

test('a list on one line that grows past 80 characters is written one entry per line', () => {
  const long = ['Read(./.env*)', 'Read(**/.env*)', 'Read(**/*.pem)', 'Read(**/id_ed25519*)'];
  const rows: [string, string, readonly string[], string][] = [
    [
      'spaces',
      '{\n  "permissions": {\n    "allow": ["Bash(ls:*)"],\n    "deny": ["Read(./secrets/**)"]\n  },\n  "env": {}\n}\n',
      long,
      '{\n  "permissions": {\n    "allow": ["Bash(ls:*)"],\n    "deny": [\n      "Read(./secrets/**)",\n      "Read(./.env*)",\n      "Read(**/.env*)",\n      "Read(**/*.pem)",\n      "Read(**/id_ed25519*)"\n    ]\n  },\n  "env": {}\n}\n',
    ],
    [
      'tabs and Windows line ends',
      '{\r\n\t"permissions": {\r\n\t\t"deny": [ "Read(./secrets/**)" ]\r\n\t}\r\n}',
      long,
      '{\r\n\t"permissions": {\r\n\t\t"deny": [\r\n\t\t\t"Read(./secrets/**)",\r\n\t\t\t"Read(./.env*)",\r\n\t\t\t"Read(**/.env*)",\r\n\t\t\t"Read(**/*.pem)",\r\n\t\t\t"Read(**/id_ed25519*)"\r\n\t\t]\r\n\t}\r\n}',
    ],
    [
      'a list that still fits stays on its line',
      '{\n  "permissions": {\n    "deny": ["Read(./secrets/**)"]\n  }\n}\n',
      ['Read(./.env*)'],
      '{\n  "permissions": {\n    "deny": ["Read(./secrets/**)", "Read(./.env*)"]\n  }\n}\n',
    ],
    [
      'a file that is one line stays one line',
      '{"permissions":{"deny":["Read(./secrets/**)"]}}',
      long,
      `{"permissions":{"deny":["Read(./secrets/**)", ${long.map((entry) => JSON.stringify(entry)).join(', ')}]}}`,
    ],
  ];
  for (const [what, before, added, after] of rows) {
    assert.equal(withDenied(before, added), after, what);
    assert.equal(withDenied(after, added), after, what);
  }
  // Exactly at the width the line stays; one character more and it is split.
  const fits = (name: string) =>
    withDenied(`{\n  "permissions": {\n    "deny": ["a"]\n  }\n}\n`, [name])!.split('\n')[2]!;
  const filler = (length: number) => 'b'.repeat(length - '    "deny": ["a", ""]'.length);
  assert.equal(fits(filler(80)).length, 80);
  assert.equal(fits(filler(81)), '    "deny": [');
});

test('setup in a subfolder says so before it looks for a project there', async (t) => {
  const p = repository(t);
  mkdirSync(p.path('billing'));
  writeFileSync(p.path('billing/build.gradle.kts'), '');
  p.commit('A module');
  await inFolder(p.path('billing'), async () => {
    assert.equal(await run(['init'], p.client), EXIT.refused);
    assert.equal(p.answer().refusal, 'checkout_refused');
    assert.match(
      p.answer().message,
      /from the root folder of your Git repository, not a subfolder/u,
    );
  });
});

test('V1.119: setup outside a Git repository, conflict callers, non-GitHub origin, and 1.0.0 upgrade note each give a clear next step', async (t) => {
  // 1. Outside a Git repository says so before stack_unknown.
  const p = repository(t);
  const outside = join(dirname(p.dir), 'not-a-git-repo');
  mkdirSync(outside);
  await inFolder(outside, async () => {
    assert.equal(await run(['init'], p.client), EXIT.refused);
    assert.equal(p.answer().refusal, 'checkout_refused');
    assert.match(p.answer().message, /not a Git repository.*git init.*temrax init/u);
  });

  // 2. Remaining conflict() callers (e.g. non-directory --repository, modified template file) give a plain user next step.
  assert.equal(
    await run(['init', '--repository', join(dirname(p.dir), 'missing-dir')], p.client),
    EXIT.refused,
  );
  assert.equal(p.answer().refusal, 'init_conflict');
  assert.match(p.answer().message, /pass an existing project folder to --repository/u);
  assert.doesNotMatch(p.answer().message, /block markers/u);

  const editedSkill = repository(t);
  mkdirSync(editedSkill.path('.agents/skills/temrax-ship'), { recursive: true });
  writeFileSync(editedSkill.path('.agents/skills/temrax-ship/SKILL.md'), 'custom skill\n');
  editedSkill.commit('Custom skill file');
  assert.equal(await editedSkill.init(), EXIT.refused);
  assert.equal(editedSkill.answer().refusal, 'init_conflict');
  assert.match(
    editedSkill.answer().message,
    /review, back up, or remove it, then run temrax init again/u,
  );

  // 6. Non-GitHub origin sets up locally with an honest note about supported commands (V1.196).
  const gitlab = repository(t);
  writeFileSync(gitlab.path('package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  writeFileSync(gitlab.path('package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
  gitlab.commit('Node project');
  git(gitlab.dir, ['remote', 'add', 'origin', 'https://gitlab.example/team/app.git']);
  await inFolder(gitlab.dir, async () => {
    assert.equal(await run(['init'], gitlab.client), EXIT.passed);
    assert.match(gitlab.answer().note, /setup.*verify run.*observe.*ui/iu);
    git(gitlab.dir, [
      'remote',
      'set-url',
      'origin',
      'https://gitlab.example/team/subgroup/app.git',
    ]);
    assert.equal(await run(['init'], gitlab.client), EXIT.passed);
    assert.match(gitlab.answer().note, /setup.*verify run.*observe.*ui/iu);
  });

  // READING-602 Should 2 / FD-6: existing 1.0.0 standard node config stays untouched and prints
  // exactly one upgrade note only when the preset now emits explicit test commands and no
  // suite-coverage note applies.
  const legacyConfig =
    JSON.stringify(
      {
        schemaVersion: 7,
        operation: { mode: 'single-user' },
        evidence: { verify: { effectLevel: 'required' } },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      },
      null,
      2,
    ) + '\n';
  const upgradeNotePattern =
    /kept your existing temrax\.config\.json.*delete temrax\.config\.json and run temrax init again/u;

  const legacy = repository(t);
  writeFileSync(
    legacy.path('package.json'),
    JSON.stringify({
      scripts: { test: 'vitest run --reporter=verbose' },
      devDependencies: { vitest: '4.0.0' },
    }),
  );
  writeFileSync(legacy.path('package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
  writeFileSync(legacy.path('temrax.config.json'), legacyConfig);
  legacy.commit('Legacy 1.0.0 node config on Vitest with extra flag');
  assert.equal(await legacy.init(), EXIT.passed, JSON.stringify(legacy.answer()));
  assert.equal(legacy.read('temrax.config.json'), legacyConfig);
  assert.equal(
    legacy.shown.filter((line) => upgradeNotePattern.test(line)).length,
    1,
    JSON.stringify(legacy.shown),
  );

  // FD-6 negative 1: plain built-in Node project (preset emits no explicit commands) -> 0 upgrade notes.
  const unchangedPreset = repository(t);
  writeFileSync(
    unchangedPreset.path('package.json'),
    JSON.stringify({ scripts: { test: 'node --test' } }),
  );
  mkdirSync(unchangedPreset.path('test'), { recursive: true });
  writeFileSync(
    unchangedPreset.path('test/a.test.mjs'),
    "import test from 'node:test';\ntest('ok', () => {});\n",
  );
  writeFileSync(unchangedPreset.path('temrax.config.json'), legacyConfig);
  unchangedPreset.commit('Legacy 1.0.0 plain node --test config');
  assert.equal(await unchangedPreset.init(), EXIT.passed, JSON.stringify(unchangedPreset.answer()));
  assert.equal(unchangedPreset.read('temrax.config.json'), legacyConfig);
  assert.equal(
    unchangedPreset.shown.filter((line) => upgradeNotePattern.test(line)).length,
    0,
    JSON.stringify(unchangedPreset.shown),
  );

  // FD-6 negative 2: suite-coverage note applies (nested package suite beside root Vitest) -> 0 upgrade notes.
  const coverageWins = repository(t);
  writeFileSync(
    coverageWins.path('package.json'),
    JSON.stringify({
      workspaces: ['sub'],
      scripts: { test: 'vitest run --reporter=verbose' },
      devDependencies: { vitest: '4.0.0' },
    }),
  );
  writeFileSync(coverageWins.path('package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
  mkdirSync(coverageWins.path('sub'), { recursive: true });
  writeFileSync(
    coverageWins.path('sub/package.json'),
    JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
  );
  writeFileSync(
    coverageWins.path('sub/a.test.ts'),
    "import { test } from 'vitest';\ntest('ok', () => {});\n",
  );
  writeFileSync(coverageWins.path('temrax.config.json'), legacyConfig);
  coverageWins.commit('Legacy 1.0.0 JS config with nested package suite');
  assert.equal(await coverageWins.init(), EXIT.passed, JSON.stringify(coverageWins.answer()));
  assert.equal(coverageWins.read('temrax.config.json'), legacyConfig);
  assert.match(coverageWins.shown.join('\n'), /No matching test command in the existing setup/u);
  assert.equal(
    coverageWins.shown.filter((line) => upgradeNotePattern.test(line)).length,
    0,
    JSON.stringify(coverageWins.shown),
  );
});

test(
  'a file that cannot be written is named with the code, and the next setup completes the rest',
  { skip: process.getuid?.() === 0 ? 'the administrator may write a read-only file' : false },
  async (t) => {
    const p = repository(t);
    writeFileSync(p.path('AGENTS.md'), '# Rules\n');
    p.commit('Rules');
    chmodSync(p.path('AGENTS.md'), 0o444);
    try {
      assert.equal(await p.init(), EXIT.refused, JSON.stringify(p.answer()));
      assert.equal(p.answer().refusal, 'init_unwritten');
      assert.match(
        p.answer().message,
        /^Temrax could not write AGENTS\.md \((?:EACCES|EPERM)\)\. .* run temrax init again\.$/u,
      );
      assert.equal(p.read('AGENTS.md'), '# Rules\n');
      assert.ok(existsSync(p.path('temrax.config.json')));
    } finally {
      // The folder of the test can only be removed again when the file can be written.
      chmodSync(p.path('AGENTS.md'), 0o644);
    }
    assert.equal(await p.init(), EXIT.passed);
    assert.ok(!p.answer().changed.includes('temrax.config.json'));
    assert.ok(p.answer().changed.includes('AGENTS.md'));
    assert.equal(await p.init(), EXIT.passed);
    assert.equal(p.answer().message, 'Already set up.');
  },
);

test('setup says once that the section holds for every agent in the repository', async (t) => {
  const p = repository(t);
  assert.equal(await p.init(), EXIT.passed);
  const note = /The section in AGENTS\.md holds for every agent that works in this repository/u;
  assert.match(p.shown.join('\n'), note);
  p.shown.length = 0;
  assert.equal(await p.init(), EXIT.passed);
  assert.doesNotMatch(p.shown.join('\n'), note);
});

test('both ship skills distinguish selected checks from a confirmed merge', async (t) => {
  const p = repository(t);
  assert.equal(await p.init(), EXIT.passed);
  for (const file of [
    '.claude/skills/temrax-ship/SKILL.md',
    '.agents/skills/temrax-ship/SKILL.md',
  ]) {
    const skill = p.read(file).replace(/\s+/gu, ' ');
    assert.match(skill, /checks required for this change and can reuse matching results/u);
    assert.match(skill, /Give the command as long as the tests take/u);
    assert.match(skill, /Confirm that the pull request has merged before reporting delivery/u);
    assert.doesNotMatch(skill, /checked and merged|prints nothing until/u);
  }
});

const GEMINI_IMPORT = '@./AGENTS.md\n';

test('a project without a sign of Gemini CLI gets no file for it', async (t) => {
  const p = repository(t);
  assert.equal(await p.init(), EXIT.passed);
  assert.ok(!p.answer().changed.includes('GEMINI.md'));
  assert.equal(existsSync(p.path('GEMINI.md')), false);
});

test('a project with the folder of Gemini CLI gets the import, once', async (t) => {
  const p = repository(t);
  mkdirSync(p.path('.gemini'));
  writeFileSync(p.path('.gemini/settings.json'), '{ "ui": { "theme": "dark" } }\n');
  p.commit('Settings of Gemini CLI');
  assert.equal(await p.init(), EXIT.passed);
  assert.ok(p.answer().changed.includes('GEMINI.md'));
  assert.equal(p.read('GEMINI.md'), GEMINI_IMPORT);
  assert.equal(await p.init(), EXIT.passed);
  assert.equal(p.answer().message, 'Already set up.');
});

test("the project's own GEMINI.md keeps its text and gets the import after it", async (t) => {
  for (const [own, after] of [
    ['# Gemini here\n', '# Gemini here\n\n' + GEMINI_IMPORT],
    ['# Gemini here\n\n@AGENTS.md\n', '# Gemini here\n\n@AGENTS.md\n'],
    ['@./AGENTS.md\r\n', '@./AGENTS.md\r\n'],
  ] as const) {
    const p = repository(t);
    writeFileSync(p.path('GEMINI.md'), own);
    p.commit('Our text for Gemini CLI');
    assert.equal(await p.init(), EXIT.passed);
    assert.equal(p.read('GEMINI.md'), after);
    assert.equal(p.answer().changed.includes('GEMINI.md'), own !== after);
  }
});

test('Gemini CLI on the path of this computer is sign enough, and the answer names it', async (t) => {
  const p = repository(t);
  const programs = p.path('../programs');
  mkdirSync(programs);
  const program = join(programs, process.platform === 'win32' ? 'gemini.cmd' : 'gemini');
  writeFileSync(program, '');
  chmodSync(program, 0o755);
  const installed: Host = {
    ...p.client,
    environment: {
      ...p.client.environment,
      PATH: [programs, p.client.environment.PATH ?? ''].join(delimiter),
    },
  };
  assert.equal(await run(['init', '--repository', p.dir], installed), EXIT.passed);
  assert.ok(p.answer().clients.includes('gemini'));
  assert.equal(p.read('GEMINI.md'), GEMINI_IMPORT);
});

test('settings that already name AGENTS.md for Gemini CLI need no file', async (t) => {
  for (const fileName of ['AGENTS.md', ['GEMINI.md', 'AGENTS.md']]) {
    const p = repository(t);
    mkdirSync(p.path('.gemini'));
    writeFileSync(p.path('.gemini/settings.json'), JSON.stringify({ context: { fileName } }));
    p.commit('Gemini CLI reads AGENTS.md here');
    assert.equal(await p.init(), EXIT.passed);
    assert.equal(existsSync(p.path('GEMINI.md')), false);
  }
});

test(
  'a GEMINI.md that is a link stays a link and does not stop setup',
  { skip: process.platform === 'win32' ? 'links need a right of their own on Windows' : false },
  async (t) => {
    const p = repository(t);
    writeFileSync(p.path('AGENTS.md'), '# Rules\n');
    symlinkSync('AGENTS.md', p.path('GEMINI.md'));
    p.commit('One text under two names');
    assert.equal(await p.init(), EXIT.passed, JSON.stringify(p.answer()));
    assert.ok(!p.answer().changed.includes('GEMINI.md'));
    assert.ok(fs.lstatSync(p.path('GEMINI.md')).isSymbolicLink());
  },
);

test('the sandbox sentence of the ship command holds for every client, and both copies wait for the user', async (t) => {
  const p = repository(t);
  assert.equal(await p.init(), EXIT.passed);
  for (const file of [
    '.claude/skills/temrax-ship/SKILL.md',
    '.agents/skills/temrax-ship/SKILL.md',
  ]) {
    const text = p.read(file);
    assert.match(
      text,
      /\nIn Antigravity, or in any other sandbox, run this after the merge with the repository/u,
    );
    assert.match(text.split('---\n')[1]!, /\ndisable-model-invocation: true\n$/u);
  }
});

test('the page says whose sessions give model and cost, and nothing about a change it cannot know', () => {
  const source = readFileSync(new URL('../src/ui/page/detail.js', import.meta.url), 'utf8');
  // The scripts of the page need its data to run, so only this one constant is evaluated.
  const literal = /\nconst MEASUREMENT = (\{[\s\S]*?\n\});\n/u.exec(source)?.[1];
  assert.ok(literal);
  const words: Record<string, string> = runInNewContext(`(${literal})`);
  assert.deepEqual(Object.keys(words), ['complete', 'partial', 'unknown']);
  assert.ok(
    words['unknown']!.endsWith(
      'so its cost is unknown. Temrax reads model and cost from the sessions of Claude Code, Codex and Antigravity only.',
    ),
  );
  // The same state stands beside a change that was merged by hand.
  for (const sentence of Object.values(words)) assert.doesNotMatch(sentence, /verified/iu);
});

test('V1.127 Part C: init hint opens with "Setup is in place. The tests cannot run yet:" on first and repeat runs and omits observation config note', async (t) => {
  const locked = (name: string, bin: Record<string, string>) => ({
    version: '4.1.4',
    resolved: `https://registry.npmjs.org/${name}/-/${name}-4.1.4.tgz`,
    integrity: `sha512-${Buffer.alloc(64, 17).toString('base64')}`,
    bin,
  });

  // 1a. Missing locked packages: hint opens with the plain-language sentence and omits schemaVersion/collectAfterDelivery.
  const missingPkgs = repository(t, 'missing-pkgs');
  const typedManifest = {
    name: 'demo',
    scripts: { test: 'node --test' },
    devDependencies: { typescript: '4.1.4' },
  };
  writeFileSync(missingPkgs.path('package.json'), JSON.stringify(typedManifest) + '\n');
  writeFileSync(
    missingPkgs.path('package-lock.json'),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': typedManifest,
        'node_modules/typescript': locked('typescript', { tsc: 'bin/tsc' }),
      },
    }) + '\n',
  );
  writeFileSync(missingPkgs.path('tsconfig.json'), '{}\n');
  mkdirSync(missingPkgs.path('test'), { recursive: true });
  writeFileSync(missingPkgs.path('test/demo.test.js'), 'export {};\n');
  missingPkgs.commit('Add Node + TypeScript project without node_modules');
  assert.equal(await missingPkgs.init(), EXIT.passed, JSON.stringify(missingPkgs.answer()));
  const pkgTerminal = missingPkgs.shown.join('\n');
  assert.match(pkgTerminal, /^Setup is in place\. The tests cannot run yet: /u);
  assert.match(pkgTerminal, /typescript.*npm ci/u);
  assert.equal(missingPkgs.answer().next, undefined);
  assert.doesNotMatch(pkgTerminal, /verify check/u);
  assert.doesNotMatch(pkgTerminal, /Setup wrote its files|Temrax cannot verify this project yet/u);
  assert.doesNotMatch(pkgTerminal, /schemaVersion|collectAfterDelivery/u);

  // 1b. Second `temrax init` (nothing written) keeps the truthful "Setup is in place." wording.
  missingPkgs.commit('Commit setup files');
  missingPkgs.shown.length = 0;
  assert.equal(await missingPkgs.init(), EXIT.passed, JSON.stringify(missingPkgs.answer()));
  assert.deepEqual(missingPkgs.answer().changed, []);
  const repeatTerminal = missingPkgs.shown.join('\n');
  assert.match(repeatTerminal, /^Setup is in place\. The tests cannot run yet: /u);
  assert.match(repeatTerminal, /Already set up\./u);
  assert.doesNotMatch(repeatTerminal, /Setup wrote its files/u);

  // 1c. Missing test file also opens with the plain-language sentence.
  const noTests = repository(t, 'no-tests');
  writeFileSync(
    noTests.path('package.json'),
    JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }) + '\n',
  );
  noTests.commit('Add script with no test files');
  assert.equal(await noTests.init(), EXIT.passed, JSON.stringify(noTests.answer()));
  const blockerTerminal = noTests.shown.join('\n');
  assert.match(blockerTerminal, /^Setup is in place\. The tests cannot run yet: /u);
  assert.doesNotMatch(
    blockerTerminal,
    /Setup wrote its files|Temrax cannot verify this project yet/u,
  );
  assert.doesNotMatch(blockerTerminal, /schemaVersion|collectAfterDelivery/u);

  // 2. Valid counterpart without any setup hint: no warning sentence and still no observation config note.
  const ready = repository(t, 'ready-no-hint');
  writeFileSync(
    ready.path('package.json'),
    JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }) + '\n',
  );
  mkdirSync(ready.path('test'), { recursive: true });
  writeFileSync(ready.path('test/demo.test.js'), 'export {};\n');
  ready.commit('Add runnable Node project with test file');
  assert.equal(await ready.init(), EXIT.passed, JSON.stringify(ready.answer()));
  const readyTerminal = ready.shown.join('\n');
  const first = readyTerminal.split('\n')[0]!;
  assert.match(first, /^Run "temrax verify check" /u);
  assert.equal(ready.answer().next, first);
  assert.doesNotMatch(readyTerminal, /Verified/u);
  ready.commit('Set up on main');
  ready.shown.length = 0;
  assert.equal(await ready.init('--json'), EXIT.passed);
  assert.deepEqual(ready.answer().changed, []);
  assert.equal(ready.answer().next, first);
  assert.deepEqual(ready.shown, []);
  assert.equal(await ready.init(), EXIT.passed);
  assert.equal(ready.shown.join('\n').split('\n')[0], first);
  assert.doesNotMatch(readyTerminal, /Setup is in place\. The tests cannot run yet:/u);
  assert.doesNotMatch(
    readyTerminal,
    /Setup wrote its files|Temrax cannot verify this project yet/u,
  );
  assert.doesNotMatch(readyTerminal, /schemaVersion|collectAfterDelivery/u);
  assert.match(
    readyTerminal,
    /Next, review the setup files and \.gitignore with your client before committing them\./u,
  );
});
