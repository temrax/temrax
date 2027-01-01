import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import {
  applyLineEnding,
  detectCheckoutLineEnding,
  detectFormatterIndentation,
  extractLeadingLicenceHeader,
  formatProjectJson,
  stripLeadingLicenceHeader,
} from '../src/init-style.ts';
import { EXIT } from '../src/outcome.ts';
import { previousProcedures } from '../src/procedure.ts';
import { makeHost } from './support/world.ts';

const APACHE_HEADER = [
  '<!--',
  'Licensed to the Apache Software Foundation (ASF) under one or more',
  'contributor license agreements. See the NOTICE file distributed with',
  'this work for additional information regarding copyright ownership.',
  '-->',
].join('\n');

const MIT_HEADER = '<!-- Copyright (c) 2026 Example Org. SPDX-License-Identifier: MIT -->';

function git(dir: string, args: readonly string[]) {
  return execFileSync('git', ['-C', dir, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function makeRepo(t: test.TestContext, name: string, files: Record<string, string | Buffer>) {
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
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--quiet', '--initial-branch', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  for (const [relative, content] of Object.entries(files)) {
    const full = join(dir, relative);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', 'Initial']);
  return { dir, client, lines, shown };
}

test('extractLeadingLicenceHeader copies only leading licence/copyright HTML comments', () => {
  assert.equal(
    extractLeadingLicenceHeader(`\uFEFF\n  ${APACHE_HEADER}\n\n# Title\n`),
    APACHE_HEADER,
  );
  assert.equal(
    extractLeadingLicenceHeader(APACHE_HEADER.replaceAll('\n', '\r\n') + '\r\n\r\n# Title\r\n'),
    APACHE_HEADER,
  );
  assert.equal(extractLeadingLicenceHeader(`${MIT_HEADER}\n# Readme\n`), MIT_HEADER);
  // Non-licence comments and non-leading comments are ignored.
  assert.equal(extractLeadingLicenceHeader('<!-- prettier-ignore-start -->\n# Title\n'), null);
  assert.equal(
    extractLeadingLicenceHeader('<!-- temrax:start -->\n## SHIP\n<!-- temrax:end -->\n'),
    null,
  );
  assert.equal(extractLeadingLicenceHeader(`# Title\n\n${APACHE_HEADER}\n`), null);
  // Stripping removes only a leading licence comment for canonical comparison.
  assert.equal(stripLeadingLicenceHeader(`${APACHE_HEADER}\n\n# Skill\nbody\n`), '# Skill\nbody\n');
  assert.equal(
    stripLeadingLicenceHeader('<!-- note -->\n\n# Skill\nbody\n'),
    '<!-- note -->\n\n# Skill\nbody\n',
  );
});

test('init copies tracked root Markdown licence header in AGENTS > README > CONTRIBUTING > SECURITY order', async (t) => {
  // 1. Existing AGENTS.md header wins over README.md and is copied word for word into new CLAUDE.md.
  {
    const { dir, client, lines } = makeRepo(t, 'agents-priority', {
      'package.json': '{"name":"demo"}\n',
      'AGENTS.md': `${APACHE_HEADER}\n\n# Project agents\n`,
      'README.md': `${MIT_HEADER}\n\n# Demo\n`,
    });
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    const claude = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    assert.equal(claude, `${APACHE_HEADER}\n\n@AGENTS.md\n`);
    // Second init stays quiet and keeps CLAUDE.md untouched.
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed);
    const second = JSON.parse(lines.at(-1)!);
    assert.deepEqual(second.changed, []);
    assert.equal(second.message, 'Already set up.');
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), claude);
  }

  // 2. When AGENTS.md is absent, README.md > CONTRIBUTING.md > SECURITY.md feeds both new root MD files.
  {
    const { dir, client, lines } = makeRepo(t, 'readme-feeds-both', {
      'package.json': '{"name":"demo"}\n',
      'README.md': `${MIT_HEADER}\n\n# Demo\n`,
      'CONTRIBUTING.md': `${APACHE_HEADER}\n\n# Contributing\n`,
    });
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    const agents = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    const claude = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    assert.ok(agents.startsWith(`${MIT_HEADER}\n\n<!-- temrax:start -->\n`));
    assert.equal(claude, `${MIT_HEADER}\n\n@AGENTS.md\n`);
    // Skill files keep their YAML frontmatter at byte 0 (never receive a root licence header).
    const skill = readFileSync(join(dir, '.claude/skills/temrax-ship/SKILL.md'), 'utf8');
    assert.ok(skill.startsWith('---\n'));
    // Second init stays quiet.
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed);
    assert.deepEqual(JSON.parse(lines.at(-1)!).changed, []);
  }

  // 3. Falls through to SECURITY.md when earlier files have no licence comment, and ignores untracked files.
  {
    const { dir, client, lines } = makeRepo(t, 'security-fallback', {
      'package.json': '{"name":"demo"}\n',
      'README.md': '<!-- TOC -->\n\n# Demo\n',
      'SECURITY.md': `${APACHE_HEADER}\n\n# Security\n`,
    });
    // Untracked CONTRIBUTING.md must be ignored even though it precedes SECURITY.md in priority.
    writeFileSync(join(dir, 'CONTRIBUTING.md'), `${MIT_HEADER}\n\n# Draft\n`);
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), `${APACHE_HEADER}\n\n@AGENTS.md\n`);
  }

  // 4. Counterpart: untracked README with licence header is ignored; no licence text of our own is ever invented.
  {
    const { dir, client, lines } = makeRepo(t, 'untracked-ignored', {
      'package.json': '{"name":"demo"}\n',
    });
    writeFileSync(join(dir, 'README.md'), `${APACHE_HEADER}\n\n# Untracked\n`);
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    assert.ok(readFileSync(join(dir, 'AGENTS.md'), 'utf8').startsWith('<!-- temrax:start -->\n'));
  }
});

test('init warns in one line when Maven or Gradle configures a licence or format plugin with no header to copy', async (t) => {
  const mavenPom = (withPlugin: boolean) =>
    `<project><modelVersion>4.0.0</modelVersion><groupId>com.example</groupId><artifactId>app</artifactId><version>1.0</version>` +
    (withPlugin
      ? '<build><plugins><plugin><groupId>org.apache.rat</groupId><artifactId>apache-rat-plugin</artifactId></plugin></plugins></build>'
      : '<licenses><license><name>Apache-2.0</name></license></licenses>') +
    '</project>\n';

  // 1. Maven apache-rat-plugin with NO root Markdown header -> one-line note naming the new files.
  {
    const { dir, client, lines, shown } = makeRepo(t, 'maven-rat-no-header', {
      'pom.xml': mavenPom(true),
      'src/test/java/AppTest.java': 'class AppTest {}\n',
      'README.md': '# App\n',
    });
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    const output = shown.join('\n');
    const noteLines = output.split('\n').filter((line) => line.includes('licence or format check'));
    assert.equal(noteLines.length, 1);
    assert.match(noteLines[0]!, /AGENTS\.md/u);
    assert.match(noteLines[0]!, /CLAUDE\.md/u);
    assert.match(noteLines[0]!, /temrax\.config\.json/u);

    // Second init creates no new files, so no warning note appears.
    shown.length = 0;
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed);
    assert.equal(shown.join('\n').includes('licence or format check'), false);
  }

  // 2. Counterpart: Maven apache-rat-plugin WITH a copied root Markdown header -> no warning note.
  {
    const { dir, client, lines, shown } = makeRepo(t, 'maven-rat-with-header', {
      'pom.xml': mavenPom(true),
      'src/test/java/AppTest.java': 'class AppTest {}\n',
      'README.md': `${APACHE_HEADER}\n\n# App\n`,
    });
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    assert.equal(shown.join('\n').includes('licence or format check'), false);
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), `${APACHE_HEADER}\n\n@AGENTS.md\n`);
  }

  // 3. Gradle Spotless plugin with no root header -> warns once; ordinary POM <licenses> without plugin -> silent.
  {
    const { dir, client, lines, shown } = makeRepo(t, 'gradle-spotless-no-header', {
      'build.gradle.kts': 'plugins { id("com.diffplug.spotless") version "7.0.0" }\n',
      'settings.gradle.kts': 'rootProject.name = "demo"\n',
      gradlew: '#!/bin/sh\n',
      'gradle/wrapper/gradle-wrapper.properties': 'distributionUrl=example\n',
      'src/test/kotlin/DemoTest.kt': 'class DemoTest\n',
    });
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    assert.ok(shown.join('\n').includes('licence or format check'));
  }

  {
    const { dir, client, lines, shown } = makeRepo(t, 'maven-plain-license-metadata', {
      'pom.xml': mavenPom(false),
      'src/test/java/AppTest.java': 'class AppTest {}\n',
    });
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    assert.equal(shown.join('\n').includes('licence or format check'), false);
  }
});

test('init matches CRLF only when tracked root text files agree, preserves existing EOL, and stays quiet on second init', async (t) => {
  const isPureCrlf = (text: string) =>
    text.includes('\r\n') && !text.replaceAll('\r\n', '').includes('\n');
  const isPureLf = (text: string) => text.includes('\n') && !text.includes('\r\n');

  // 1. All tracked root text files use CRLF (+ a binary root file ignored) -> all new files use CRLF, including JSON & skills.
  {
    const { dir, client, lines } = makeRepo(t, 'crlf-checkout', {
      'package.json': '{\r\n  "name": "crlf-demo"\r\n}\r\n',
      'README.md': `${APACHE_HEADER.replaceAll('\n', '\r\n')}\r\n\r\n# CRLF Demo\r\n`,
      'logo.bin': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a]),
    });
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    for (const file of [
      'temrax.config.json',
      'AGENTS.md',
      'CLAUDE.md',
      '.claude/settings.json',
      '.claude/skills/temrax-ship/SKILL.md',
      '.agents/skills/temrax-ship/agents/openai.yaml',
    ]) {
      assert.ok(isPureCrlf(readFileSync(join(dir, file), 'utf8')), `${file} must use CRLF`);
    }
    assert.equal(
      readFileSync(join(dir, 'CLAUDE.md'), 'utf8'),
      `${APACHE_HEADER.replaceAll('\n', '\r\n')}\r\n\r\n@AGENTS.md\r\n`,
    );

    // Second init on CRLF + header files stays completely quiet.
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed);
    const second = JSON.parse(lines.at(-1)!);
    assert.deepEqual(second.changed, []);
    assert.equal(second.message, 'Already set up.');
  }

  // 2. Counterpart: mixed root line endings (one CRLF, one LF) -> new files stay LF.
  {
    const { dir, client, lines } = makeRepo(t, 'mixed-eol', {
      'package.json': '{\r\n  "name": "mixed"\r\n}\r\n',
      'README.md': '# Mixed LF\n',
    });
    assert.equal(detectCheckoutLineEnding(dir, ['package.json', 'README.md']), '\n');
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    assert.ok(isPureLf(readFileSync(join(dir, 'temrax.config.json'), 'utf8')));
    assert.ok(isPureLf(readFileSync(join(dir, 'AGENTS.md'), 'utf8')));
    assert.ok(isPureLf(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')));
  }

  // 3. Existing files keep their own line endings (LF AGENTS.md & .claude/settings.json in a CRLF checkout).
  {
    const { dir, client, lines } = makeRepo(t, 'existing-keeps-eol', {
      'package.json': '{\r\n  "name": "demo"\r\n}\r\n',
      'README.md': '# CRLF\r\n',
      'AGENTS.md': '# Existing LF agents\n',
      '.claude/settings.json': '{\n  "permissions": {\n    "allow": []\n  }\n}\n',
    });
    // Rewrite AGENTS.md outside Git's tracked root check? Here AGENTS.md is LF so checkout is mixed;
    // keep CRLF root files and test appending to a CRLF AGENTS.md keeps CRLF while LF settings.json keeps LF.
    writeFileSync(join(dir, 'AGENTS.md'), '# Existing CRLF agents\r\n');
    git(dir, ['add', 'AGENTS.md']);
    git(dir, ['commit', '-qm', 'CRLF agents']);

    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    assert.ok(isPureCrlf(readFileSync(join(dir, 'AGENTS.md'), 'utf8')));
    assert.ok(isPureCrlf(readFileSync(join(dir, 'temrax.config.json'), 'utf8')));
    assert.ok(isPureLf(readFileSync(join(dir, '.claude/settings.json'), 'utf8')));
  }

  // 4. V1.84 + V1.97: 1.0.0 wrote setup files with LF in a CRLF checkout -> second init stays quiet
  //    (and renews an earlier 1.0.0 procedure in place keeping its licence header and LF).
  {
    const { dir, client, lines } = makeRepo(t, 'v1-lf-in-crlf-checkout', {
      'package.json': '{\r\n  "name": "legacy-crlf"\r\n}\r\n',
      'README.md': `${APACHE_HEADER.replaceAll('\n', '\r\n')}\r\n\r\n# Legacy\r\n`,
    });
    // Simulate a 1.0.0 init that wrote all setup files with LF (before committing them, so checkout is still pure CRLF).
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    const setupFiles = [
      'temrax.config.json',
      'AGENTS.md',
      'CLAUDE.md',
      '.claude/settings.json',
      '.claude/skills/temrax-spec/SKILL.md',
      '.claude/skills/temrax-define/SKILL.md',
      '.claude/skills/temrax-ship/SKILL.md',
      '.agents/skills/temrax-spec/SKILL.md',
      '.agents/skills/temrax-spec/agents/openai.yaml',
      '.agents/skills/temrax-define/SKILL.md',
      '.agents/skills/temrax-define/agents/openai.yaml',
      '.agents/skills/temrax-ship/SKILL.md',
      '.agents/skills/temrax-ship/agents/openai.yaml',
    ];
    for (const file of setupFiles) {
      const lf = applyLineEnding(readFileSync(join(dir, file), 'utf8'), '\n');
      writeFileSync(join(dir, file), lf);
    }
    // Second init sees LF files in a CRLF checkout as already set up and leaves them untouched.
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    const quiet = JSON.parse(lines.at(-1)!);
    assert.deepEqual(quiet.changed, []);
    assert.equal(quiet.message, 'Already set up.');
    assert.ok(isPureLf(readFileSync(join(dir, 'temrax.config.json'), 'utf8')));
    assert.ok(isPureLf(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')));

    // Earlier 1.0.0 procedure with a licence header in front and LF renews cleanly, preserving header + LF.
    const earlierText = `${APACHE_HEADER}\n\n<!-- temrax:start -->\n\n${previousProcedures[0]!}\n<!-- temrax:end -->\n`;
    writeFileSync(join(dir, 'AGENTS.md'), earlierText);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-qm', 'Legacy 1.0.0 LF setup']);

    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    const renewed = JSON.parse(lines.at(-1)!);
    assert.deepEqual(renewed.changed, ['AGENTS.md']);
    const agentsAfter = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(agentsAfter.startsWith(`${APACHE_HEADER}\n\n<!-- temrax:start -->\n`));
    assert.ok(isPureLf(agentsAfter));
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed);
    assert.deepEqual(JSON.parse(lines.at(-1)!).changed, []);
  }
});

function checkPrettier(dir: string, files: readonly string[]) {
  const prettierBin = createRequire(import.meta.url).resolve('prettier/bin/prettier.cjs');
  // `#674` adds `.gitignore` to every project; Prettier has no parser for `.gitignore`, so verify it directly.
  const formattable = files.filter((file) => file !== '.gitignore');
  if (files.includes('.gitignore')) {
    assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), '**/.claude/settings.local.json\n');
  }
  return execFileSync(process.execPath, [prettierBin, '--check', ...formattable], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('init passes default Prettier in five projects without reformatting existing settings', async (t) => {
  const examples: Record<string, Record<string, string>> = {
    node: {
      'package.json': '{"name":"demo","scripts":{"test":"node --test"}}\n',
      'test/example.test.js': '',
    },
    python: {
      'pyproject.toml': '[tool.pytest.ini_options]\n',
      'test_example.py': 'def test_one(): assert True\n',
    },
    vitest: {
      'package.json':
        '{"name":"demo","scripts":{"test":"vitest run --config vitest.config.ts"},"devDependencies":{"vitest":"4.1.10"}}\n',
      'package-lock.json': '{"lockfileVersion":3,"packages":{}}\n',
      'test/example.test.ts': '',
      'vitest.config.ts': 'export default {};\n',
    },
    go: {
      'go.mod': 'module example.org/demo\n\ngo 1.23\n',
      'example_test.go': 'package demo\nimport "testing"\nfunc TestDemo(t *testing.T) {}\n',
    },
    playwright: {
      'package.json':
        '{"name":"demo","scripts":{"test:e2e":"playwright test"},"devDependencies":{"@playwright/test":"1.50.0"}}\n',
      'package-lock.json':
        '{"name":"demo","lockfileVersion":3,"packages":{"":{"devDependencies":{"@playwright/test":"1.50.0"}}}}\n',
      'playwright.config.ts':
        'export default {testDir:"./e2e",webServer:{command:"npm run dev",port:3000}};\n',
      'e2e/smoke.spec.ts': 'import { test } from "@playwright/test"; test("s", () => {});\n',
    },
  };
  for (const [name, files] of Object.entries(examples)) {
    const { dir, client, lines } = makeRepo(t, name, files);
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    const { changed } = JSON.parse(lines.at(-1)!) as { changed: string[] };
    assert.ok(changed.includes('temrax.config.json'));
    assert.match(
      readFileSync(join(dir, '.gitignore'), 'utf8'),
      /^\*\*\/\.claude\/settings\.local\.json$/mu,
    );
    checkPrettier(
      dir,
      changed.filter((file) => file !== '.gitignore'),
    );
    if (name === 'vitest') {
      const file = join(dir, 'temrax.config.json');
      const existing = JSON.stringify(JSON.parse(readFileSync(file, 'utf8')), null, 4) + '\n';
      writeFileSync(file, existing);
      assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
      assert.equal(readFileSync(file, 'utf8'), existing);
    }
  }
});

test('init matches tracked Prettier, Biome and EditorConfig indentation and stays quiet after reformatting', async (t) => {
  // 1. Prettier tabWidth: 4 with solo Playwright (inline "environment": ["PLAYWRIGHT_BROWSERS_PATH"]).
  {
    const { dir, client, lines } = makeRepo(t, 'prettier-tab4-playwright', {
      'package.json':
        JSON.stringify(
          {
            name: 'demo',
            scripts: { 'test:e2e': 'playwright test' },
            devDependencies: { '@playwright/test': '^1.50.0' },
          },
          null,
          4,
        ) + '\n',
      'package-lock.json':
        '{"name":"demo","lockfileVersion":3,"packages":{"":{"devDependencies":{"@playwright/test":"^1.50.0"}}}}\n',
      'playwright.config.ts':
        'export default { testDir: "./e2e", webServer: { command: "npm run dev", port: 3000 } };\n',
      'e2e/smoke.spec.ts': 'import { test } from "@playwright/test"; test("s", () => {});\n',
      '.prettierrc':
        JSON.stringify(
          { singleQuote: true, semi: false, tabWidth: 4, trailingComma: 'none' },
          null,
          4,
        ) + '\n',
    });
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    const initResult = JSON.parse(lines.at(-1)!);
    const configText = readFileSync(join(dir, 'temrax.config.json'), 'utf8');
    assert.ok(configText.includes('\n    "schemaVersion":'));
    assert.ok(configText.includes('"environment": ["PLAYWRIGHT_BROWSERS_PATH"]'));
    assert.ok(
      readFileSync(join(dir, '.claude/settings.json'), 'utf8').includes('\n    "permissions":'),
    );
    assert.equal(
      readFileSync(join(dir, '.agents/skills/temrax-ship/agents/openai.yaml'), 'utf8'),
      'policy:\n    allow_implicit_invocation: false\n',
    );
    checkPrettier(dir, initResult.changed);
    // Second init stays quiet.
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    assert.deepEqual(JSON.parse(lines.at(-1)!).changed, []);
  }

  // 2. SvelteKit official prettier.config.js (useTabs: true, printWidth: 100, overrides with nested tabWidth).
  {
    const { dir, client, lines } = makeRepo(t, 'prettier-svelte-js-config', {
      'package.json':
        JSON.stringify(
          { name: 'demo', scripts: { test: 'vitest run' }, devDependencies: { vitest: '^3.0.0' } },
          null,
          '\t',
        ) + '\n',
      'package-lock.json':
        '{"name":"demo","lockfileVersion":3,"packages":{"":{"devDependencies":{"vitest":"^3.0.0"}}}}\n',
      'src/sum.test.ts': 'import { test } from "vitest"; test("a", () => {});\n',
      'prettier.config.js': [
        "/** @type {import('prettier').Config} */",
        'export default {',
        "\toverrides: [{ files: '*.md', options: { tabWidth: 4 } }],",
        '\tuseTabs: true,',
        '\tsingleQuote: true,',
        "\ttrailingComma: 'none',",
        '\tprintWidth: 100,',
        '};',
        '',
      ].join('\n'),
    });
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    const initResult = JSON.parse(lines.at(-1)!);
    assert.ok(
      readFileSync(join(dir, 'temrax.config.json'), 'utf8').includes('\n\t"schemaVersion":'),
    );
    assert.ok(
      readFileSync(join(dir, '.claude/settings.json'), 'utf8').includes('\n\t"permissions":'),
    );
    assert.equal(
      readFileSync(join(dir, '.agents/skills/temrax-ship/agents/openai.yaml'), 'utf8'),
      'policy:\n  allow_implicit_invocation: false\n',
    );
    checkPrettier(dir, initResult.changed);
    // Reformatting temrax.config.json and openai.yaml does not trigger init_conflict on repeat init.
    const cfgPath = join(dir, 'temrax.config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify(JSON.parse(readFileSync(cfgPath, 'utf8')), null, 4) + '\n',
    );
    writeFileSync(
      join(dir, '.agents/skills/temrax-ship/agents/openai.yaml'),
      'policy:\n    allow_implicit_invocation: false\n',
    );
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    assert.deepEqual(JSON.parse(lines.at(-1)!).changed, []);
    // Refusal counterparts: broken YAML nesting, illegal tab indent, or changed value still refuse with init_conflict.
    for (const invalid of [
      'policy:\nallow_implicit_invocation: false\n',
      'policy:\n\tallow_implicit_invocation: false\n',
      'policy:\n  allow_implicit_invocation: true\n',
    ]) {
      writeFileSync(join(dir, '.agents/skills/temrax-ship/agents/openai.yaml'), invalid);
      assert.equal(await run(['init', '--repository', dir], client), EXIT.refused);
      assert.equal(JSON.parse(lines.at(-1)!).refusal, 'init_conflict');
    }
  }

  // 3. YAML .prettierrc.yml, JS/TS Prettier variants, package.json#prettier, biome.jsonc (with comments & string commas), .editorconfig, and untracked counterpart.
  {
    const yamlRepo = makeRepo(t, 'prettier-yaml', {
      'package.json': '{"name":"demo"}\n',
      '.prettierrc.yml': '# format\ntabWidth: 3\nprintWidth: 100\n',
    });
    assert.deepEqual(
      detectFormatterIndentation(yamlRepo.dir, ['package.json', '.prettierrc.yml']),
      {
        jsonIndent: '   ',
        yamlIndent: '   ',
        jsonPrintWidth: 100,
      },
    );

    const jsHelperRepo = makeRepo(t, 'prettier-js-helper-ignored', {
      'package.json': '{"name":"demo"}\n',
      'prettier.config.mjs': [
        'const helper = { tabWidth: 4, useTabs: true };',
        'export default {',
        "  url: 'https://prettier.io',",
        '  printWidth: 100,',
        '};',
        '',
      ].join('\n'),
    });
    assert.deepEqual(
      detectFormatterIndentation(jsHelperRepo.dir, ['package.json', 'prettier.config.mjs']),
      {
        jsonIndent: '  ',
        yamlIndent: '  ',
        jsonPrintWidth: 100,
      },
    );

    const jsVarExportRepo = makeRepo(t, 'prettier-js-const-export', {
      'package.json': '{"name":"demo"}\n',
      'prettier.config.ts': [
        'const config: Record<string, unknown> = defineConfig({',
        "  'useTabs': true,",
        '  tabWidth: 4,',
        '});',
        'export default config;',
        '',
      ].join('\n'),
    });
    assert.deepEqual(
      detectFormatterIndentation(jsVarExportRepo.dir, ['package.json', 'prettier.config.ts']),
      {
        jsonIndent: '\t',
        yamlIndent: '    ',
        jsonPrintWidth: 80,
      },
    );

    const pkgPrettier = makeRepo(t, 'pkg-prettier', {
      'package.json':
        JSON.stringify({ name: 'demo', prettier: { useTabs: true, tabWidth: 4 } }) + '\n',
    });
    assert.deepEqual(detectFormatterIndentation(pkgPrettier.dir, ['package.json']), {
      jsonIndent: '\t',
      yamlIndent: '    ',
      jsonPrintWidth: 80,
    });

    const biomeRepo = makeRepo(t, 'biome-jsonc', {
      'package.json': '{"name":"demo"}\n',
      'biome.jsonc':
        '// Biome settings\n{\n  "files": { "includes": ["a, ]"] },\n  "formatter": { "indentStyle": "tab", "indentWidth": 4, "lineWidth": 100, },\n}\n',
    });
    assert.deepEqual(detectFormatterIndentation(biomeRepo.dir, ['package.json', 'biome.jsonc']), {
      jsonIndent: '\t',
      yamlIndent: '    ',
      jsonPrintWidth: 100,
    });

    const ecRepo = makeRepo(t, 'editorconfig-only', {
      'package.json': '{"name":"demo"}\n',
      '.editorconfig':
        '[*]\nindent_style = space\nindent_size = 2\n[*.json]\nindent_style = tab\n[*.{yml,yaml}]\nindent_size = 4\n',
    });
    assert.deepEqual(detectFormatterIndentation(ecRepo.dir, ['package.json', '.editorconfig']), {
      jsonIndent: '\t',
      yamlIndent: '    ',
      jsonPrintWidth: 80,
    });

    // Combined EditorConfig glob [*.{json,yml,yaml}] applies to both JSON and YAML, and passes Prettier.
    const ecCombined = makeRepo(t, 'editorconfig-combined-glob', {
      'package.json':
        JSON.stringify(
          {
            name: 'demo',
            scripts: { test: 'vitest run', 'test:e2e': 'playwright test' },
            devDependencies: { vitest: '^3.0.0', '@playwright/test': '^1.50.0' },
          },
          null,
          4,
        ) + '\n',
      'package-lock.json':
        '{"name":"demo","lockfileVersion":3,"packages":{"":{"devDependencies":{"vitest":"^3.0.0","@playwright/test":"^1.50.0"}}}}\n',
      'src/sum.test.ts': 'import { test } from "vitest"; test("a", () => {});\n',
      'playwright.config.ts':
        'export default { testDir: "./e2e", webServer: { command: "npm run dev", port: 3000 } };\n',
      'e2e/smoke.spec.ts': 'import { test } from "@playwright/test"; test("s", () => {});\n',
      '.prettierrc': '{}\n',
      '.editorconfig': 'root = true\n[*.{json,yml,yaml}]\nindent_style = space\nindent_size = 4\n',
    });
    assert.equal(
      await run(['init', '--repository', ecCombined.dir], ecCombined.client),
      EXIT.passed,
      ecCombined.lines.at(-1),
    );
    checkPrettier(ecCombined.dir, JSON.parse(ecCombined.lines.at(-1)!).changed);

    // EditorConfig alone (no .prettierrc) still keeps short JSON arrays inline and passes Prettier.
    const ecAlone = makeRepo(t, 'editorconfig-alone-playwright', {
      'package.json':
        JSON.stringify(
          {
            name: 'demo',
            scripts: { test: 'vitest run', 'test:e2e': 'playwright test' },
            devDependencies: { vitest: '^3.0.0', '@playwright/test': '^1.50.0' },
          },
          null,
          4,
        ) + '\n',
      'package-lock.json':
        '{"name":"demo","lockfileVersion":3,"packages":{"":{"devDependencies":{"vitest":"^3.0.0","@playwright/test":"^1.50.0"}}}}\n',
      'src/sum.test.ts': 'import { test } from "vitest"; test("a", () => {});\n',
      'playwright.config.ts':
        'export default { testDir: "./e2e", webServer: { command: "npm run dev", port: 3000 } };\n',
      'e2e/smoke.spec.ts': 'import { test } from "@playwright/test"; test("s", () => {});\n',
      '.editorconfig': 'root = true\n[*]\nindent_size = 4\n',
    });
    assert.equal(
      await run(['init', '--repository', ecAlone.dir], ecAlone.client),
      EXIT.passed,
      ecAlone.lines.at(-1),
    );
    checkPrettier(ecAlone.dir, JSON.parse(ecAlone.lines.at(-1)!).changed);

    // Untracked .prettierrc is ignored (stays default 2-space indent, no formatter printWidth).
    const untracked = makeRepo(t, 'untracked-prettierrc', {
      'package.json': '{"name":"demo"}\n',
    });
    writeFileSync(join(untracked.dir, '.prettierrc'), '{"tabWidth":4}\n');
    assert.deepEqual(detectFormatterIndentation(untracked.dir, ['package.json']), {
      jsonIndent: '  ',
      yamlIndent: '  ',
      jsonPrintWidth: null,
    });

    // formatProjectJson matches Prettier's exact printWidth boundary including trailing commas.
    const boundary = makeRepo(t, 'prettier-boundary', { 'package.json': '{"name":"demo"}\n' });
    for (const padLen of [65, 66, 67]) {
      const sample = { arr: ['x'.repeat(padLen)], tail: true };
      const formatted = formatProjectJson(sample, '  ', 80, 2);
      writeFileSync(join(boundary.dir, 'sample.json'), formatted);
      checkPrettier(boundary.dir, ['sample.json']);
    }
  }
});

test('init passes the format check for TOML, overrides, EditorConfig globs and line ends, and says what it cannot do', async (t) => {
  const prettierBin = createRequire(import.meta.url).resolve('prettier/bin/prettier.cjs');
  const setUp = async (name: string, files: Record<string, string>) => {
    const repo = makeRepo(t, name, { 'package.json': '{ "name": "demo" }\n', ...files });
    const { dir, client, lines } = repo;
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    return { ...repo, result: JSON.parse(lines.at(-1)!) };
  };
  const unformatted = (dir: string, changed: readonly string[]): readonly string[] => {
    const files = changed.filter((file) => file !== '.gitignore');
    try {
      execFileSync(process.execPath, [prettierBin, '--check', ...files], {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return [];
    } catch (error) {
      return String((error as { stderr: Buffer }).stderr)
        .split('\n')
        .flatMap((line) => files.filter((file) => line.trim().endsWith(` ${file}`)));
    }
  };
  const note = (result: { notes?: string[] }, pattern: RegExp) =>
    (result.notes ?? []).filter((line) => pattern.test(line));
  const UNREAD = /cannot read the format settings/u;

  const cured: Record<string, Record<string, string>> = {
    toml: { '.prettierrc.toml': '# style\ntabWidth = 4\nuseTabs = true\n' },
    'json-override': {
      '.prettierrc': '{"overrides":[{"files":"*.json","options":{"tabWidth":4}}]}\n',
    },
    'yaml-override': {
      '.prettierrc.json': '{"overrides":[{"files":["*.{yml,yaml}"],"options":{"tabWidth":4}}]}\n',
    },
    'editorconfig-brace': {
      '.prettierrc': '{}\n',
      '.editorconfig': 'root = true\n[{*.json,*.yaml}]\nindent_size = 4\n',
    },
    'editorconfig-crlf': {
      '.prettierrc': '{}\n',
      '.editorconfig': 'root = true\n[*]\nend_of_line = crlf\n',
    },
    'empty-config': { '.prettierrc': '' },
    'prettier-crlf': { '.prettierrc': '{"endOfLine":"crlf"}\n' },
  };
  for (const [name, files] of Object.entries(cured)) {
    const { dir, result } = await setUp(name, files);
    assert.deepEqual(unformatted(dir, result.changed), [], name);
    assert.deepEqual(note(result, UNREAD), [], name);
  }

  // Biome indents with tabs unless the project says otherwise.
  for (const [name, text, start] of [
    ['biome-default', '{}\n', '{\n\t"'],
    ['biome-space', '{"formatter":{"indentStyle":"space"}}\n', '{\n  "'],
    ['biome-off', '{"formatter":{"enabled":false}}\n', '{\n  "'],
  ] as const) {
    const { dir } = await setUp(name, { 'biome.json': text });
    assert.ok(readFileSync(join(dir, 'temrax.config.json'), 'utf8').startsWith(start), name);
  }

  for (const [name, files] of Object.entries({
    'shared-config': { 'package.json': '{ "name": "demo", "prettier": "@example/style" }\n' },
    'imported-config': { 'prettier.config.mjs': "export { default } from '@example/style';\n" },
    'spread-config': {
      'prettier.config.mjs': "import base from './base.mjs';\nexport default { ...base };\n",
    },
  } as Record<string, Record<string, string>>)) {
    const { result } = await setUp(name, files);
    const [line, ...more] = note(result, UNREAD);
    assert.ok(line?.includes('temrax.config.json') && more.length === 0, name);
  }

  for (const wrap of ['always', 'never']) {
    const { dir, result } = await setUp(`prose-${wrap}`, {
      '.prettierrc': `{"proseWrap":"${wrap}"}\n`,
    });
    const [line, ...more] = note(result, /\.prettierignore/u);
    assert.equal(more.length, 0);
    for (const file of unformatted(dir, result.changed)) assert.ok(line?.includes(file), file);
  }
  const { result } = await setUp('prose-preserve', {
    '.prettierrc': '{"proseWrap":"preserve"}\n',
  });
  assert.deepEqual(note(result, /\.prettierignore|cannot read/u), []);
});
