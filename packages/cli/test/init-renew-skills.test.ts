import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { previousProcedures } from '../src/procedure.ts';
import { skillFiles } from '../src/skills.ts';
import { project } from './support/init-project.ts';
import { commitAll } from './support/test-command.ts';

const files = {
  'package.json': '{"scripts":{"test":"node --test"}}',
  'cart.test.js': 'require("node:test")("cart", () => {});\n',
};

// The complete generated file from 89739bca, independent of the current templates.
const ship = `---
name: temrax-ship
description: Deliver one package with Temrax, checked and merged. Runs only when the user calls it.
disable-model-invocation: true
---

# SHIP: deliver one package

If \`AGENTS.md\` has no Temrax section, stop and name \`temrax init\`. Follow its SHIP section for the
order given with this command. If the package already has a draft pull request, continue there. If
the draft lacks the acceptance or the QA plan that the DEFINE section asks for, do that first.

First run \`temrax observe session --role implementer\`. It notes whose work this is, so that its cost has
a name. Without a local copy use \`npx temrax\`. If it answers \`not_marked\`, follow its hint once.
Then go on, whatever it answers.

If the order is a package from \`docs/plan/\`, read its entry, its milestone, "For every milestone",
the decisions and the source sections it names. In the same pull request, tick \`delivered\` on that
package's own line; change other lines of the plan only for a split. A package is delivered when
its pull request is merged. Where the plan and \`main\` disagree about what is delivered or how the
product behaves today, \`main\` is right.

\`temrax deliver\` runs the project's tests and prints nothing until it ends. Give the command as
long as the tests take, and do not end it early.

In Antigravity, or in any other sandbox, run this after the merge with the repository and the pull
request number, and read its answer. The sandbox ends the collection that \`temrax deliver\` starts
in the background:
\`temrax observe --fetch --github-repository <owner/repo> --github-pull-request <number>\`.
Then go on, whatever it answers.
`;
const claude = '.claude/skills/temrax-ship/SKILL.md';
const agents = '.agents/skills/temrax-ship/SKILL.md';

test('init renews the earlier client guidance but preserves a local edit', async (t) => {
  const { text: current, previous } = skillFiles.find((file) => file.name === agents)!;
  const old = previous
    .at(-1)!
    .replace(
      'Follow its SHIP section.\nSave client defaults in a separate change with `temrax agents set` and `--client`. Never hand-edit JSON.',
      'Follow its SHIP section for the\norder given with this command.',
    );
  assert.equal(old, previous.at(-2));
  assert.notEqual(old, current);
  const own = old.replace('Follow its SHIP section', 'Follow our project rules');
  const p = project(t, { ...files, [claude]: old, [agents]: own });
  const blocked = await p.init();
  assert.equal(blocked.exit, EXIT.refused);
  assert.equal(blocked.answer.refusal, 'init_conflict');
  assert.equal(readFileSync(join(p.folder, agents), 'utf8'), own);
  assert.equal(readFileSync(join(p.folder, claude), 'utf8'), old);

  writeFileSync(join(p.folder, agents), old);
  commitAll(p.folder, {});
  assert.equal((await p.init()).exit, EXIT.passed);
  for (const name of [agents, claude])
    assert.equal(readFileSync(join(p.folder, name), 'utf8'), current);
});

test('init renews both untouched SHIP files once and keeps their line endings', async (t) => {
  const p = project(t, {
    ...files,
    '.gitattributes': '*.md -text\n',
    [claude]: ship,
    [agents]: ship.replaceAll('\n', '\r\n'),
  });
  const { exit, answer } = await p.init();
  assert.equal(exit, EXIT.passed);
  for (const name of [claude, agents]) {
    assert.ok(answer.changed.includes(name));
    const current = skillFiles.find((file) => file.name === name)!.text;
    const expected = name === agents ? current.replaceAll('\n', '\r\n') : current;
    assert.equal(readFileSync(join(p.folder, name), 'utf8'), expected);
  }
  const again = await p.init();
  assert.equal(again.exit, EXIT.passed);
  assert.deepEqual(again.answer.changed, []);
});

for (const name of [claude, agents]) {
  test(`init refuses a one-character edit in ${name} before renewing either copy`, async (t) => {
    const edited = ship.replace('checked and merged.', 'checked and merged!');
    const old = { [claude]: ship, [agents]: ship, [name]: edited };
    const p = project(t, { ...files, ...old });
    const { exit, answer } = await p.init();
    assert.equal(exit, EXIT.refused);
    assert.equal(answer.refusal, 'init_conflict');
    assert.ok(answer.message.includes(name));
    for (const [path, text] of Object.entries(old))
      assert.equal(readFileSync(join(p.folder, path), 'utf8'), text);
    assert.ok(!existsSync(join(p.folder, 'temrax.config.json')));
  });
}

test('SPEC and DEFINE name no result for a change with only the plan, and renew their 1.6.2 files', async (t) => {
  const line = '`Criterion none: only the plan`';
  // Digests of the complete files that the published 1.6.2 wrote, with LF endings.
  const published = {
    'temrax-spec': '04728b15c80b7845fc777f8f7d1b3da4bcd77e5ca9b58ee02dff2c69d29823e7',
    'temrax-define': 'd035d209ff1e1fa44d8e9e04bae505bbe15ce6df11dfe143b420ff3c0e7a5c75',
  };
  for (const [command, digest] of Object.entries(published)) {
    const texts = skillFiles.filter(({ name }) => name.endsWith(`/${command}/SKILL.md`));
    const old = texts[0]!.previous.find(
      (text) => createHash('sha256').update(text).digest('hex') === digest,
    )!;
    assert.ok(old && !old.includes(line), command);
    assert.equal(texts[0]!.text.split(line).length, 2, command);
    const place = Object.fromEntries(texts.map(({ name }) => [name, old]));
    const p = project(t, { ...files, ...place });
    const edited = join(p.folder, texts[1]!.name);
    writeFileSync(edited, old + 'Our own rule.\n');
    commitAll(p.folder, {});
    assert.equal((await p.init()).answer.refusal, 'init_conflict', command);
    writeFileSync(edited, old);
    commitAll(p.folder, {});
    assert.equal((await p.init()).exit, EXIT.passed, command);
    for (const { name, text } of texts)
      assert.equal(readFileSync(join(p.folder, name), 'utf8'), text);
  }
});

test('SPEC counts the numbered points of a source, and renews its 1.6.3 file', async (t) => {
  const texts = skillFiles.filter(({ name }) => name.endsWith('/temrax-spec/SKILL.md'));
  const old = texts[0]!.previous.at(-1)!;
  assert.match(old, /has no `temrax\.config\.json`, nothing can land/u);
  assert.doesNotMatch(old, /points have a place/u);
  assert.match(texts[0]!.text, /list all numbers with a search, not from memory/u);
  const p = project(t, { ...files, ...Object.fromEntries(texts.map(({ name }) => [name, old])) });
  assert.equal((await p.init()).exit, EXIT.passed);
  for (const { name, text } of texts)
    assert.equal(readFileSync(join(p.folder, name), 'utf8'), text);
});

test('SPEC asks what tells two of the same name apart, and renews its 1.6.4 file', async (t) => {
  const texts = skillFiles.filter(({ name }) => name.endsWith('/temrax-spec/SKILL.md'));
  // SHA-256 of the complete SPEC file on tag v1.6.4, with LF endings.
  const digest = 'f4ca3aa307e454bffd2db7ab3ac54d2d075ed719dbf57f7a706f4f63b2285354';
  const old = texts[0]!.previous.find(
    (text) => createHash('sha256').update(text).digest('hex') === digest,
  );
  assert.ok(old);
  const asked =
    /What tells two people, orders or things with the same name apart is one, if the source does not say it\./u;
  assert.doesNotMatch(old.replace(/\s+/gu, ' '), asked);
  for (const { text } of texts) assert.match(text.replace(/\s+/gu, ' '), asked);
  const p = project(t, { ...files, ...Object.fromEntries(texts.map(({ name }) => [name, old])) });
  const own = join(p.folder, texts[1]!.name);
  writeFileSync(own, old + 'Our own rule.\n');
  commitAll(p.folder, {});
  assert.equal((await p.init()).answer.refusal, 'init_conflict');
  writeFileSync(own, old);
  commitAll(p.folder, {});
  assert.equal((await p.init()).exit, EXIT.passed);
  for (const { name, text } of texts)
    assert.equal(readFileSync(join(p.folder, name), 'utf8'), text);
});

test('SHIP proves every statement of a check in the running program, and renews its 1.6.3 file', async (t) => {
  const texts = skillFiles.filter(({ name }) => name.endsWith('/temrax-ship/SKILL.md'));
  const old = texts[0]!.previous.find(
    (text) => text.includes('lowercase name, e.g.') && !text.includes('not at a helper'),
  )!;
  assert.doesNotMatch(old, /not at a helper/u);
  assert.match(texts[0]!.text, /one line per statement of its `Check`, refusals included/u);
  assert.match(texts[0]!.text, /To prove absence, first send it through\./u);
  const p = project(t, { ...files, ...Object.fromEntries(texts.map(({ name }) => [name, old])) });
  assert.equal((await p.init()).exit, EXIT.passed);
  for (const { name, text } of texts)
    assert.equal(readFileSync(join(p.folder, name), 'utf8'), text);
});

test('init renews the published SHIP files and procedure of 1.6.4', async (t) => {
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  // Digests of the texts on the tag v1.6.4, with LF endings.
  assert.equal(
    digest(previousProcedures.at(-1)!),
    'a112d759fe0704b008b1953216cf598d50faac8af48a2f552bd0bf5f55045639',
  );
  const texts = skillFiles.filter(({ name }) => name.endsWith('/temrax-ship/SKILL.md'));
  const old = texts[0]!.previous.find(
    (text) => digest(text) === '12429863c468c9104ee0a94db63ad2b066b6d30a1c681adee710f0a2115d8971',
  )!;
  assert.match(old, /If delivery asks for a review/u);
  const p = project(t, { ...files, ...Object.fromEntries(texts.map(({ name }) => [name, old])) });
  assert.equal((await p.init()).exit, EXIT.passed);
  for (const { name, text } of texts)
    assert.equal(readFileSync(join(p.folder, name), 'utf8'), text);
});

const defineFiles = skillFiles.filter(({ name }) => name.endsWith('/temrax-define/SKILL.md'));

test('init renews both complete pre-acceptance methods and keeps the package box separate', async (t) => {
  const old = new Set([
    '5b1955493bc34866aee249bfe58cf0576f6880a0677acf8a6b536c3fff75654a',
    '96472a092b9ecc87826d6fdc294e87a9805d83f29f5de0eec386350321dce978',
  ]);
  const methods = skillFiles.filter((file) => /temrax-(define|ship)\/SKILL\.md$/u.test(file.name));
  assert.equal(methods.length, 4);
  const earlier = methods.map(({ name, previous }) => {
    const text = previous.find((entry) =>
      old.has(createHash('sha256').update(entry).digest('hex')),
    );
    assert.ok(text, name);
    return [name, text] as const;
  });
  const p = project(t, { ...files, ...Object.fromEntries(earlier) });
  assert.equal((await p.init()).exit, EXIT.passed);
  for (const { name, text } of methods) {
    assert.equal(readFileSync(join(p.folder, name), 'utf8'), text);
    if (name.includes('define'))
      assert.match(text, /- \[ \] accepted[\s\S]+### M2\.1[\s\S]+- \[ \] delivered/u);
    else assert.match(text, /M2-ACCEPTANCE\.md/u);
  }
});

test('both DEFINE files ask for agreement across places for one choice, including a past date', () => {
  assert.equal(defineFiles.length, 2);
  for (const { name, text } of defineFiles) {
    const step = text.slice(
      text.indexOf('2. Give each package'),
      text.indexOf('3. A prerequisite'),
    );
    assert.ok(
      step
        .replace(/\s+/gu, ' ')
        .includes(
          'If the same number, list or state appears in several places (page, table, export, message, API), say in one statement of `Check` that they agree for the same choice. Name the choice and its value (such as team Blue) in that statement, including the date if it is in the past.',
        ),
      name,
    );
  }
});

test('init refuses an edit to DEFINE from 1.6.4 and renews both untouched copies', async (t) => {
  // SHA-256 of the complete DEFINE file on tag v1.6.4, with LF endings.
  const digest = '690c8571ced1ec58fa837ab6b86c03d754fcd010d506b4349231835ac7ffa56d';
  const old = defineFiles[0]!.previous.find(
    (text) => createHash('sha256').update(text).digest('hex') === digest,
  );
  assert.ok(old);
  const first = defineFiles[0]!.name;
  const second = defineFiles[1]!.name;
  const edited = old + 'Our own rule.\n';
  const p = project(t, { ...files, [first]: old, [second]: edited });
  assert.equal((await p.init()).answer.refusal, 'init_conflict');
  assert.equal(readFileSync(join(p.folder, first), 'utf8'), old);
  assert.equal(readFileSync(join(p.folder, second), 'utf8'), edited);
  commitAll(p.folder, { [second]: old });
  assert.equal((await p.init()).exit, EXIT.passed);
  for (const { name, text } of defineFiles)
    assert.equal(readFileSync(join(p.folder, name), 'utf8'), text);
});

test('DEFINE and SHIP ask what changes for those who use it today, and DEFINE renews its 1.6.3 file', async (t) => {
  const named = (command: string) =>
    skillFiles.filter(({ name }) => name.endsWith(`/${command}/SKILL.md`));
  const texts = named('temrax-define');
  const old = texts[0]!.previous.find((text) => text.includes('with the line `Criterion none'))!;
  assert.doesNotMatch(old, /data changes for whom/u);
  assert.match(texts[0]!.text, /stands only under "Source" is not covered\./u);
  for (const { text } of [...texts, ...named('temrax-ship')])
    assert.match(
      text.replaceAll('\n', ' '),
      /existing output, interface or data changes for whom\./u,
    );
  const p = project(t, { ...files, ...Object.fromEntries(texts.map(({ name }) => [name, old])) });
  assert.equal((await p.init()).exit, EXIT.passed);
  for (const { name, text } of texts)
    assert.equal(readFileSync(join(p.folder, name), 'utf8'), text);
});

test('SPEC, DEFINE and SHIP name the way on a Git server without pull requests, and DEFINE names /temrax-ship', () => {
  for (const command of ['temrax-spec', 'temrax-define']) {
    const texts = skillFiles.filter(({ name }) => name.endsWith(`/${command}/SKILL.md`));
    assert.equal(texts.length, 2);
    for (const { text } of texts)
      assert.match(
        text.replace(/\s+/gu, ' '),
        /other than GitHub .{0,90}land (?:it|the list) with `temrax deliver`/u,
      );
  }
  for (const { text } of defineFiles) {
    const flat = text.replace(/\s+/gu, ' ');
    assert.match(flat, /open pull requests first \(on another Git server, pushed branches\)/u);
    assert.match(
      flat,
      /nearest valid case\. A stand-in for a server refuses in the test what the real one refuses\./u,
    );
    assert.match(
      flat,
      /next step in a fresh conversation is `\/temrax-ship <ID>`\. Only if you build this change in the same conversation, first run `temrax observe session --role implementer`\./u,
    );
  }
  const ships = skillFiles.filter(({ name }) => name.endsWith('/temrax-ship/SKILL.md'));
  assert.equal(ships.length, 2);
  for (const { text } of ships) {
    assert.match(
      text.replace(/\s+/gu, ' '),
      /Other Git servers: continue on the pushed draft branch and land with `temrax deliver`\./u,
    );
    assert.ok((text.match(/\S+/gu)?.length ?? 0) <= 560);
  }
});

test('init refuses an untouched SHIP file in place of SPEC', async (t) => {
  const name = '.agents/skills/temrax-spec/SKILL.md';
  const p = project(t, { ...files, [name]: ship });
  const { exit, answer } = await p.init();
  assert.equal(exit, EXIT.refused);
  assert.equal(answer.refusal, 'init_conflict');
  assert.ok(answer.message.includes(name));
  assert.equal(readFileSync(join(p.folder, name), 'utf8'), ship);
});

for (const source of ['personal', 'project', 'visible']) {
  test(`repeat init checks for files hidden by personal exclusions (${source})`, async (t) => {
    const p = project(t, {
      ...files,
      ...(source === 'project' ? { '.gitignore': '/editor.tmp\n' } : {}),
    });
    if (source === 'personal') writeFileSync(join(p.folder, '.git/info/exclude'), '/editor.tmp\n');
    const extra = join(p.folder, 'editor.tmp');
    if (source !== 'visible') writeFileSync(extra, 'private');
    const first = await p.init();
    assert.equal(first.exit, EXIT.passed);
    if (source === 'personal') assert.match(first.answer.note, /verification sees extra files/u);
    commitAll(p.folder, {});
    p.shown();
    if (source === 'visible') writeFileSync(extra, 'private');
    const { exit, answer } = await p.init();
    assert.equal(exit, EXIT.passed);
    assert.deepEqual(answer.changed, []);
    for (const output of [answer.note ?? '', p.shown()]) {
      assert.equal(output.includes('verification sees extra files'), source === 'personal');
      assert.ok(!output.includes('editor.tmp'));
    }
  });
}
