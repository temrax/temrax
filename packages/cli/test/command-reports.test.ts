// What the reports of a project test command prove and what the run deletes before it
// (`docs/design/test-commands.md`, "Reports"). Each refusal stands beside its valid counterpart.
import assert from 'node:assert/strict';
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import type { TestCommandConfig } from '@temrax/schema/config';
import { plantLink } from '../../core/test/support/link-target.ts';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { copyPath, indexPath, readIndex, reportFolder } from '../src/commands/judge.ts';
import { moduleOf } from '../src/commands/patterns.ts';
import { searchFiles } from '../src/commands/report-files.ts';
import { git } from './support/gate-world.ts';
import {
  command,
  FAILED,
  PASSED,
  runOnce,
  suite,
  type Files,
  type ToolPlan,
} from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });
const ONE = { total: 1, passed: 1, failed: 0, skipped: 0 };

test('one report with a passed case proves the run; nothing less does', async (t) => {
  const rows: [string, ToolPlan, unknown][] = [
    ['a passed case', { write: { 'target/a.xml': PASSED } }, ONE],
    [
      'a failed case, also with exit code 0',
      { write: { 'target/a.xml': FAILED } },
      { total: 2, passed: 1, failed: 1, skipped: 0 },
    ],
    [
      'a failed case beside an unreadable report',
      { write: { 'target/a.xml': FAILED, 'target/b.xml': '<testsuite>' } },
      { total: 2, passed: 1, failed: 1, skipped: 0 },
    ],
    ['no report', {}, 'tool_failed'],
    ['a report that ends early', { write: { 'target/a.xml': PASSED.slice(0, 80) } }, 'tool_failed'],
    ['no case', { write: { 'target/a.xml': suite('') } }, 'tool_failed'],
    [
      'only skipped cases',
      { write: { 'target/a.xml': suite('<testcase name="a"><skipped/></testcase>') } },
      'tool_failed',
    ],
    [
      'a good report beside an unreadable one',
      { write: { 'target/a.xml': PASSED, 'target/b.xml': '' } },
      'tool_failed',
    ],
  ];
  for (const [name, tool, expected] of rows)
    assert.deepEqual((await runOnce(t, command(), plan(tool))).evidence, expected, name);
  const failing = await runOnce(t, command(), plan({ write: { 'target/a.xml': PASSED }, exit: 3 }));
  assert.equal(failing.exit, 3);
});

test('the run folder and standard output hold reports too', async (t) => {
  const own = command({ reports: [{ files: '{reports}/*.xml' }] });
  const written = await runOnce(t, own, plan({ write: { '{reports}/a.xml': PASSED } }));
  assert.deepEqual(written.evidence, ONE);
  assert.equal((await runOnce(t, own, plan({}))).evidence, 'tool_failed');
  const printed = command({ reports: 'stdout' });
  assert.deepEqual((await runOnce(t, printed, plan({ print: PASSED }))).evidence, ONE);
  // What it complains about is kept beside the report and never becomes a part of it.
  const noisy = plan({ print: PASSED, complain: 'a warning\n' });
  assert.deepEqual((await runOnce(t, printed, noisy)).evidence, ONE);
  assert.equal((await runOnce(t, printed, plan({}))).evidence, 'tool_failed');
});

test('every module with tests needs a report unless the base takes it out', async (t) => {
  const files = '{module}/target/TEST-*.xml';
  const marks = '{module}/test/**/*Test.java';
  const sources = {
    'core/test/a/SumTest.java': '',
    'old/legacy/test/OldTest.java': '',
    'docs/readme.txt': '',
  };
  const core = { 'core/target/TEST-a.xml': PASSED };
  const run = async (modules: string[], write: Record<string, string>, extra = {}) =>
    (
      await runOnce(t, command({ reports: [{ files, modules }] }), {
        ...sources,
        ...extra,
        ...plan({ write }),
      })
    ).evidence;
  assert.equal(await run([marks], core), 'tool_failed');
  const both = { ...core, 'old/legacy/target/TEST-b.xml': PASSED };
  assert.deepEqual(await run([marks], both), { ...ONE, total: 2, passed: 2 });
  // The entry takes out the folder and everything below it, and no other folder.
  assert.deepEqual(await run([marks, '!old'], core), ONE);
  assert.equal(await run([marks, '!legacy'], core), 'tool_failed');
  // An empty report shows that no test of the module ran.
  assert.equal(
    await run([marks], { ...core, 'old/legacy/target/TEST-b.xml': suite('') }),
    'tool_failed',
  );
  // `{module}` is also the folder of the command itself.
  const root = { 'test/RootTest.java': '' };
  assert.equal(await run([marks, '!old'], core, root), 'tool_failed');
  assert.deepEqual(await run([marks, '!old', '!.'], core, root), ONE);
  assert.equal(moduleOf(files, 'target/TEST-a.xml'), '.');
  assert.equal(moduleOf(files, 'a/b/target/TEST-a.xml'), 'a/b');
  assert.equal(moduleOf(files, 'a/target/other/TEST-a.xml'), null);
});

test('an optional report may be missing, but what it says counts', async (t) => {
  const own = command({
    reports: [{ files: 'target/*.xml' }, { files: 'target/it/*.xml', optional: true }],
  });
  const run = async (write: Record<string, string>) =>
    (await runOnce(t, own, plan({ write }))).evidence;
  assert.deepEqual(await run({ 'target/a.xml': PASSED }), ONE);
  assert.equal(await run({ 'target/it/a.xml': PASSED }), 'tool_failed');
  assert.deepEqual(await run({ 'target/a.xml': PASSED, 'target/it/a.xml': FAILED }), {
    total: 3,
    passed: 2,
    failed: 1,
    skipped: 0,
  });
  // One file that two entries match counts once and satisfies both.
  const twice = command({
    reports: [{ files: 'target/a.xml' }, { files: '{module}/target/*.xml' }],
  });
  assert.deepEqual(
    (await runOnce(t, twice, plan({ write: { 'target/a.xml': PASSED } }))).evidence,
    ONE,
  );
});

test('an old report is deleted before the run and can never count', async (t) => {
  const old = (repository: string) => {
    mkdirSync(join(repository, 'target'));
    writeFileSync(join(repository, 'target/old.xml'), PASSED);
    writeFileSync(join(repository, 'target/notes.txt'), 'kept');
  };
  const { repository, evidence } = await runOnce(t, command(), plan({}), old);
  assert.equal(evidence, 'tool_failed');
  assert.equal(existsSync(join(repository, 'target/old.xml')), false);
  assert.equal(readFileSync(join(repository, 'target/notes.txt'), 'utf8'), 'kept');
  const next = plan({ write: { 'target/new.xml': PASSED } });
  assert.deepEqual((await runOnce(t, command(), next, old)).evidence, ONE);
});

test('a folder that is gone holds no report; one that stays unreadable is named', async (t) => {
  const { root } = makeHost(t);
  for (const folder of ['target/kept', 'target/other'])
    mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, 'target/kept/a.xml'), PASSED);
  /** Searches while a build daemon plays with `target/other`: it cannot be listed `times` times. */
  let searches = 0;
  const search = (times: number, meanwhile: () => void = () => undefined) =>
    searchFiles(root, 'target/**/*.xml', (folder) => {
      if (folder === root) searches += 1;
      if (basename(folder) === 'other' && times-- > 0) {
        meanwhile();
        throw new Error('EPERM');
      }
      return readdirSync(folder);
    });
  const files = ['target/kept/a.xml'];
  assert.deepEqual(await search(Infinity), { files, unreadable: ['target/other'] });
  assert.equal(searches, 2);
  // The second look can read it, and what lies there counts.
  writeFileSync(join(root, 'target/other/b.xml'), FAILED);
  assert.deepEqual(await search(1), { files: [...files, 'target/other/b.xml'], unreadable: [] });
  const leave = () => rmSync(join(root, 'target/other'), { recursive: true });
  assert.deepEqual(await search(1, leave), { files, unreadable: [] });
  // Both looks find it in the listing above it, and each time it is gone before its turn.
  const other = join(root, 'target/other');
  let gone = 0;
  const vanishing = await searchFiles(root, 'target/**/*.xml', (folder) => {
    if (basename(folder) === 'target') mkdirSync(other, { recursive: true });
    if (folder === other) {
      gone += 1;
      rmSync(other, { recursive: true, force: true });
    }
    return readdirSync(folder);
  });
  assert.deepEqual(vanishing, { files, unreadable: [] });
  assert.ok(gone > 0);
  // A file that was listed and is gone at its turn is no report either.
  const listed = (folder: string) => [...readdirSync(folder), 'gone.xml'];
  assert.deepEqual(await searchFiles(root, 'target/**/*.xml', listed), { files, unreadable: [] });
});

/** While `act` runs, nobody can list a folder named `locked` that is there, the first `times` times. */
async function unlisted<T>(act: () => Promise<T>, times = Infinity): Promise<T> {
  const real = fs.readdirSync;
  const readdirSync = (folder: string, ...rest: []) => {
    if (basename(String(folder)) !== 'locked' || !existsSync(folder) || times-- <= 0)
      return real(folder, ...rest);
    throw Object.assign(new Error('as the system says it'), { code: 'EACCES' });
  };
  Object.assign(fs, { readdirSync });
  syncBuiltinESMExports();
  try {
    return await act();
  } finally {
    Object.assign(fs, { readdirSync: real });
    syncBuiltinESMExports();
  }
}

// Once with the rights of a real folder, and once on every system.
for (const real of [true, false])
  test(
    `an unreadable folder stops the command before the run and blocks a green one after it${real ? '' : ', on every system'}`,
    {
      skip:
        real && (process.platform === 'win32' || process.getuid?.() === 0)
          ? 'this user can read every folder of the test'
          : false,
    },
    async (t) => {
      const lock = real ? { lock: 'target/locked' } : {};
      const own = command({ reports: [{ files: 'target/**/*.xml' }] });
      const answer = async (tool: ToolPlan, before?: (repository: string) => void) => {
        const once = () => runOnce(t, own, plan(tool), before);
        const { repository, reports, evidence } = await (real ? once() : unlisted(once));
        chmodSync(join(repository, 'target/locked'), 0o755);
        const index = JSON.parse(readFileSync(join(reports, indexPath(own.name)), 'utf8'));
        return { evidence, refusal: index.refusal, problems: index.problems };
      };
      const write = { 'target/a.xml': PASSED, 'target/locked/b.xml': FAILED };
      // A red run stays red, whatever else could not be read.
      const red = { ...write, 'target/a.xml': FAILED };
      const { evidence } = await answer({ write: red, ...lock });
      assert.partialDeepStrictEqual(evidence, { failed: 1 });
      const NAMED = '"target/locked" cannot be read, so';
      assert.deepEqual(await answer({ write, ...lock }), {
        evidence: 'tool_failed',
        refusal: null,
        problems: [`${NAMED} a report that lies there is missing.`],
      });
      const locked = (repository: string) => {
        mkdirSync(join(repository, 'target/locked'), { recursive: true });
        if (real) chmodSync(join(repository, 'target/locked'), 0);
      };
      const witness = join(makeHost(t).root, 'runs');
      assert.deepEqual(await answer({ write: { 'target/a.xml': PASSED }, witness }, locked), {
        evidence: 'tool_failed',
        refusal: `The command did not start: ${NAMED} an old report may lie there.`,
        problems: [],
      });
      assert.equal(existsSync(witness), false);
    },
  );

test('a folder that can be read at the second try blocks nothing', async (t) => {
  const own = command({ reports: [{ files: 'target/**/*.xml' }] });
  const write = { 'target/a.xml': PASSED, 'target/locked/b.xml': PASSED };
  const { evidence } = await unlisted(() => runOnce(t, own, plan({ write })), 1);
  assert.deepEqual(evidence, { total: 2, passed: 2, failed: 0, skipped: 0 });
});

test('a file behind a link is neither deleted nor read', async (t) => {
  const written: Files = { 'target/inner/new.xml': PASSED, 'target/new.xml': PASSED };
  for (const reports of [
    [{ files: 'target/*.xml' }],
    [{ files: '{module}/target/*.xml' }],
    [{ files: 'target/**/*.xml' }],
  ] satisfies TestCommandConfig['reports'][])
    for (const place of ['target', 'target/inner'])
      for (const write of [{}, written]) {
        let outside = '';
        const { evidence, repository } = await runOnce(
          t,
          command({ reports }),
          plan({ write }),
          (repository, root) => {
            outside = join(root, 'outside');
            mkdirSync(outside);
            writeFileSync(join(outside, 'old.xml'), FAILED);
            if (place.includes('/')) mkdirSync(join(repository, 'target'));
            symlinkSync(outside, join(repository, place), 'junction');
          },
        );
        assert.equal(readFileSync(join(outside, 'old.xml'), 'utf8'), FAILED);
        const entry = join(repository, place);
        assert.ok(lstatSync(entry).isSymbolicLink());
        assert.equal(fs.realpathSync.native(entry), outside);
        // Only a report in a real folder counts.
        const real = place === 'target/inner' && Object.keys(write).length > 0;
        assert.deepEqual(evidence, real ? ONE : 'tool_failed');
      }
});

test(
  'a report that is itself a symbolic link is neither deleted through nor read',
  { skip: process.platform === 'win32' ? 'file links need a privilege on Windows' : false },
  async (t) => {
    let outside = '';
    const { evidence, repository } = await runOnce(t, command(), plan({}), (repository, root) => {
      outside = join(root, 'old.xml');
      writeFileSync(outside, PASSED);
      mkdirSync(join(repository, 'target'));
      symlinkSync(outside, join(repository, 'target/old.xml'));
    });
    assert.equal(readFileSync(outside, 'utf8'), PASSED);
    const entry = join(repository, 'target/old.xml');
    assert.ok(lstatSync(entry).isSymbolicLink());
    assert.equal(fs.realpathSync.native(entry), outside);
    assert.equal(evidence, 'tool_failed');
  },
);

test('no pattern reaches into the data of Git or into installed packages', async (t) => {
  const branches = (repository: string) => git(repository, ['branch', '--format=%(refname:short)']);
  for (const files of [
    '*/refs/heads/*.xml',
    '.git/refs/heads/*.xml',
    '.GIT/refs/heads/*.xml',
    'GIT~1/refs/heads/*.xml',
    '{module}/refs/heads/*.xml',
    '**/heads/*.xml',
    'node_modules/refs/heads/*.xml',
  ]) {
    const own = command({ reports: [{ files }] });
    const old = (repository: string) => {
      git(repository, ['branch', 'old.xml']);
      mkdirSync(join(repository, 'node_modules/refs/heads'), { recursive: true });
      writeFileSync(join(repository, 'node_modules/refs/heads/old.xml'), PASSED);
    };
    const { repository, evidence } = await runOnce(t, own, plan({}), old);
    assert.equal(evidence, 'tool_failed', files);
    assert.equal(branches(repository), 'main\nold.xml', files);
    assert.ok(existsSync(join(repository, 'node_modules/refs/heads/old.xml')), files);
  }
  // The same pattern finds a report in an ordinary folder.
  const own = command({ reports: [{ files: '*/refs/heads/*.xml' }] });
  const next = plan({ write: { 'target/refs/heads/new.xml': PASSED } });
  assert.deepEqual((await runOnce(t, own, next)).evidence, ONE);
});

const WINDOWS = process.platform === 'win32';
/** A script that starts the invented tool with its own arguments. */
function writeScript(folder: string): string {
  mkdirSync(folder, { recursive: true });
  const script = join(folder, WINDOWS ? 'build.cmd' : 'build');
  const text = WINDOWS
    ? `@"${process.execPath}" tool.mjs %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" tool.mjs "$@"\n`;
  writeFileSync(script, text, { mode: 0o755 });
  return script;
}

test('a tool behind a link runs only while the link leads to the planned file', async (t) => {
  const own = command({ args: ['plan.json'] });
  const green = plan({ write: { 'target/a.xml': PASSED } });
  for (const [now, expected] of [
    ['one', ONE],
    // The other file has the same content, so only its place tells them apart.
    ['two', 'tool_failed'],
  ] as const) {
    const { evidence } = await runOnce(t, own, green, (_, root) => {
      const file = writeScript(join(root, 'one'));
      const start = join(root, 'current', basename(writeScript(join(root, 'two'))));
      symlinkSync(join(root, now), join(root, 'current'), 'junction');
      return { start, file };
    });
    assert.deepEqual(evidence, expected, now);
  }
});

test('a script receives every argument as it is written', async (t) => {
  const given = ['a b', '(c)', '', "it's", 'x\\y', 'k=v,w;z', '-Dkey=a b', 'ü'];
  const run = (args: string[]) =>
    runOnce(
      t,
      command({ args: ['plan.json', ...args], reports: [{ files: 'target/a.xml' }] }),
      plan({ write: { 'target/a.xml': PASSED }, args: 'target/args.json' }),
      (_, root) => {
        const file = writeScript(join(root, 'tools'));
        return { start: file, file };
      },
    );
  const { repository, evidence } = await run(given);
  assert.deepEqual(evidence, ONE);
  assert.deepEqual(JSON.parse(readFileSync(join(repository, 'target/args.json'), 'utf8')), given);
  if (WINDOWS) assert.equal((await run(['a\\'])).evidence, 'tool_failed');
});

test('a report that Git tracks is kept and stops the command', async (t) => {
  const reports = [{ files: 'reports/*.xml' }];
  const files = { 'reports/old.xml': PASSED, ...plan({ write: { 'reports/new.xml': PASSED } }) };
  const { repository, evidence } = await runOnce(t, command({ reports }), files);
  assert.equal(evidence, 'tool_failed');
  assert.equal(readFileSync(join(repository, 'reports/old.xml'), 'utf8'), PASSED);
  assert.equal(git(repository, ['status', '--porcelain']), '');
});

test('a coloured report of a test command is read, and a red case stays red', () => {
  const read = junitXml(
    Buffer.from(
      suite(
        '<testcase name="&#27;[32mworks"><system-out>\u001b[0m</system-out></testcase>' +
          '<testcase name="fails"><failure message="\u001b[31mno"/></testcase>',
      ),
    ),
  );
  assert.deepEqual(
    read.map(({ id, outcome }) => [id, outcome]),
    [
      ['␛[32mworks', 'passed'],
      ['fails', 'failed'],
    ],
  );
  for (const broken of [
    suite('<testcase\u001bname="a"/>'),
    // Two names would become one, and a report cut off in the middle.
    suite('<testcase name="\u001ba"/><testcase name="␛a"/>'),
    '<testsuites><testsuite><testcase name="\u001b[31m',
  ])
    assert.throws(() => junitXml(Buffer.from(broken)), /well formed/u, broken);
});

test('the JUnit reading takes the forms of other tools and hides no failure', () => {
  const read = (text: string) => {
    try {
      return junitXml(Buffer.from(text))
        .map((entry) => entry.outcome[0] + (entry.flaky ? '*' : ''))
        .join('');
    } catch {
      return 'refused';
    }
  };
  const one = '<testcase name="a"/>';
  const rows: [string, string][] = [
    // Form: accepted.
    [`<testsuites>${suite(one).split('\n')[1]}</testsuites>`, 'p'],
    [suite(one, ' xmlns:x="urn:x" x:schema="s" flakes="1"'), 'p'],
    [`\ufeff${suite(one)}`, 'p'],
    [suite(`<properties><property name="a" value="&lt;"/></properties>${one}`), 'p'],
    [suite(`<testcase/><testcase name="a"/><testcase name="a"/>`), 'ppp'],
    [suite(`${one}<testcase name="a"><failure/></testcase>`), 'pf'],
    [suite(`<testcase name="a"><system-out><![CDATA[<failure/>]]></system-out></testcase>`), 'p'],
    // Results.
    [suite('<testcase name="a"><failure/></testcase>'), 'f'],
    [suite('<testcase name="a"><error/></testcase>'), 'f'],
    [suite('<testcase name="a"><x:failure/></testcase>', ' xmlns:x="urn:x"'), 'f'],
    [suite('<testcase name="a" status="failed"/>'), 'f'],
    [suite('<testcase name="a" status="notrun"/>'), 's'],
    [suite('<testcase name="a" result="suppressed"/>'), 's'],
    [suite('<testcase name="a"><skipped/><failure/></testcase>'), 'f'],
    [suite('<testcase name="a"><flakyFailure><stackTrace/></flakyFailure></testcase>'), 'p*'],
    [suite('<testcase name="a"><flakyError/><failure/></testcase>'), 'f*'],
    [suite('<testcase name="a"><failure/><rerunFailure/></testcase>'), 'f'],
    // Totals: more than the cases show is never green.
    [suite(one, ' tests="1" failures="0"'), 'p'],
    [suite(one, ' tests="2"'), 'refused'],
    [suite(one, ' failures="1"'), 'refused'],
    [suite(one, ' errors="1"'), 'refused'],
    [suite(`${one}${one}`, ' skipped="1"'), 'ps'],
    [suite(one, ' tests="many"'), 'refused'],
    // pytest 9 unittest.TestCase.subTest increments suite tests above testcase count; allow only
    // a single pytest suite whose other counters agree exactly, and still refuse wrong totals.
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        `<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="333">${one}${one}</testsuite>` +
        '</testsuites>',
      'pp',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        `<testsuite name="custom_suite" errors="0" failures="0" skipped="1" tests="113">${one}<testcase name="b"><skipped/></testcase></testsuite>` +
        '</testsuites>',
      'ps',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites>' +
        `<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="5">${one}</testsuite>` +
        '</testsuites>',
      'p',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?>' +
        `<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="5">${one}</testsuite>`,
      'p',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        '<testsuite name="pytest" errors="0" failures="1" skipped="0" tests="5"><testcase name="a"><failure message="subtest boom"/></testcase></testsuite>' +
        '</testsuites>',
      'f',
    ],
    // Refusal twins for pytest 9 subtests: wrong counters, non-pytest suites, missing/extra suites.
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites>' +
        `<testsuite name="jest" errors="0" failures="0" skipped="0" tests="5">${one}</testsuite>` +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="other">' +
        `<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="5">${one}</testsuite>` +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        `<testsuite name="pytest" errors="0" failures="0" tests="5">${one}</testsuite>` +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        '<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="5"></testsuite>' +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        '<testsuite name="pytest" errors="0" failures="0" skipped="1" tests="5"><testcase name="a"><skipped/></testcase></testsuite>' +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        `<testsuite name="pytest" errors="0" failures="1" skipped="0" tests="5">${one}</testsuite>` +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        `<testsuite name="pytest" errors="1" failures="0" skipped="0" tests="5">${one}</testsuite>` +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        `<testsuite name="pytest" errors="0" failures="0" skipped="1" tests="5">${one}${one}</testsuite>` +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        `<testsuite name="pytest" errors="0" failures="0" skipped="0" disabled="1" tests="5">${one}</testsuite>` +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        `<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="1">${one}${one}</testsuite>` +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        `<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="0">${one}</testsuite>` +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests" tests="5">' +
        `<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="5">${one}</testsuite>` +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        `<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="5">${one}</testsuite>` +
        `<testsuite name="other" errors="0" failures="0" skipped="0" tests="1">${one}</testsuite>` +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        `<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="5">${one}<testsuite name="inner">${one}</testsuite></testsuite>` +
        '</testsuites>',
      'refused',
    ],
    [
      '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
        `${one}<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="5">${one}</testsuite>` +
        '</testsuites>',
      'refused',
    ],
    // Whatever could hide a result.
    [suite(`<group>${one}</group>`), 'refused'],
    [suite(`<group><inner><failure/></inner></group>${one}`), 'refused'],
    [suite(`<failure/>${one}`), 'refused'],
    [suite(`<testcase name="a"><properties><error/></properties></testcase>`), 'refused'],
    [suite(`<testcase name="a">${one}</testcase>`), 'refused'],
    [`<!DOCTYPE testsuite [<!ENTITY a "b">]>${suite(one).split('\n')[1]}`, 'refused'],
    ['<html/>', 'refused'],
    ['', 'refused'],
    [suite(one) + suite(one).split('\n')[1], 'refused'],
    [suite('<testcase name="a">'), 'refused'],
    [suite('<testcase name="&unknown;"/>'), 'refused'],
    // Text and markup XML does not allow, each beside its valid form.
    ...(
      [
        ['a &lt; b &#x41; &#10;', '&undefined;'],
        ['&amp;', '&'],
        ['a ] ]&gt;', 'a ]]>'],
        ['&#9;', '&#xFFFE;'],
        ['\t\r\n', '\ufffe[31m'],
        ['<![CDATA[ & < ]] > ]]>', '<![CDATA[ \uffff ]]>'],
        ['<!-- a - b -->', '<!-- a -- b -->'],
        ['<?tool a?>', '<?xml version="1.0"?>'],
        ['<a:b-1 c="d"/>', '<1a/>'],
        ['<a b="c"\n/>', '<a b="c"\u00a0/>'],
        // Both ends of what XML 1.0 allows in a name, and the neighbours it does not.
        ['<a\u00b7/>', '<a\u00b2/>'],
        ['<\u200c/>', '<\u200b/>'],
        ['<\u{10000}/>', '<\u{f0000}/>'],
        ['<a\u0300 b\u2040="c"/>', '<\u0300/>'],
        ['<\u037f/>', '<\u037e/>'],
        ['&#00000065;&#x00000041;', '&#x0000FFFF;'],
        ['&#x0010ffff;', '&#x00110000;'],
        ['&#1114111;', `&#${'9'.repeat(400)};`],
      ] as const
    ).flatMap(([valid, refused]): [string, string][] => [
      [suite(`<testcase name="a"><system-out>${valid}</system-out></testcase>`), 'p'],
      [suite(`<testcase name="a"><system-out>${refused}</system-out></testcase>`), 'refused'],
    ]),
    [` ${suite(one)}`, 'refused'],
    [`${suite(one)}\u00a0`, 'refused'],
    [suite(one).replace('version="1.0" ', ''), 'refused'],
    [suite(one).replace('UTF-8', 'ISO-8859-1'), 'p'],
    [suite('<testcase name="ü"/>').replace('UTF-8', 'ISO-8859-1'), 'refused'],
  ];
  for (const [text, expected] of rows) {
    const order = expected === 'ps' ? ['ps', 'sp'] : [expected];
    assert.ok(order.includes(read(text)), `${read(text)}: ${text}`);
  }
  assert.throws(() => junitXml(Uint8Array.of(0x3c, 0xff)), /UTF-8/u);
});

for (const kind of ['missing', 'populated'] as const) {
  test(`the private report folder replaces a link to a ${kind} directory with fresh reports`, async (t) => {
    const own = command({ reports: [{ files: '{reports}/*.xml' }] });
    const result = await runOnce(
      t,
      own,
      plan({ write: { '{reports}/a.xml': PASSED } }),
      (_repository, root) => {
        const folder = join(root, 'private', reportFolder(own.name));
        mkdirSync(dirname(folder), { recursive: true });
        plantLink(t, kind, folder);
      },
    );
    assert.ok(lstatSync(join(result.reports, reportFolder(own.name))).isDirectory());
    assert.equal(result.exit, 0);
    assert.equal(readFileSync(join(result.reports, copyPath(own.name, 0)), 'utf8'), PASSED);
    assert.deepEqual(result.evidence, ONE);
  });
}

test('Gradle binary results without matching XML reports block on any exit code and clean stale binaries safely', async (t) => {
  const gradleReports = [
    { files: '{module}/build/test-results/test/TEST-*.xml' },
    { files: '{module}/build/test-results/*/TEST-*.xml', optional: true },
  ];
  const gradleCmd = command({ reports: gradleReports });
  const gitignore = { '.gitignore': 'build/\ntarget/\n.temrax/\n' };
  const readProblems = (reportsDir: string, name = 'tests') => {
    const bytes = readFileSync(join(reportsDir, ...indexPath(name).split('/')));
    return readIndex(bytes, name)?.problems ?? [];
  };

  // Two Gradle tasks wrote binary results while XML reports exist in only one folder (RxJava collision).
  for (const exit of [0, 1]) {
    const collided = await runOnce(t, gradleCmd, {
      ...gitignore,
      ...plan({
        exit,
        write: {
          'build/test-results/test/binary/results-generic.bin': 'bin',
          'build/test-results/testNG/binary/results-generic.bin': 'bin',
          'build/test-results/test/TEST-Tck.xml': PASSED,
        },
      }),
    });
    assert.equal(collided.exit, exit);
    assert.equal(collided.evidence, 'tool_failed');
    assert.deepEqual(readProblems(collided.reports), [
      "Gradle ran 2 test tasks (test, testNG) with binary test results, but XML reports were found in only 1 folder (test); XML reports may be disabled, moved, or overwriting another task's folder.",
    ]);
  }

  // Single task with junitXml.required = false (binary written, zero XMLs) blocks on any exit code.
  for (const exit of [0, 1]) {
    const disabled = await runOnce(t, gradleCmd, {
      ...gitignore,
      ...plan({
        exit,
        write: { 'build/test-results/test/binary/results-generic.bin': 'bin' },
      }),
    });
    assert.equal(disabled.exit, exit);
    assert.equal(disabled.evidence, 'tool_failed');
    assert.deepEqual(readProblems(disabled.reports), [
      'Gradle task "test" wrote binary test results, but no XML report was found; XML reports may be disabled or written outside the configured report path.',
    ]);
  }

  // Isolated redirected task (e.g. split testNG alone): 1 binary folder (testNG) and 1 XML folder (test) passes.
  const isolatedRedirected = await runOnce(
    t,
    command({ reports: [{ files: '{module}/build/test-results/test/TEST-*.xml' }] }),
    {
      ...gitignore,
      ...plan({
        write: {
          'build/test-results/testNG/binary/results-generic.bin': 'bin',
          'build/test-results/test/TEST-Tck.xml': PASSED,
        },
      }),
    },
    (repository) => {
      // Stale untracked binary and XML left from an earlier task run must be removed before the command starts.
      mkdirSync(join(repository, 'build/test-results/test/binary'), { recursive: true });
      writeFileSync(join(repository, 'build/test-results/test/binary/results-generic.bin'), 'old');
      writeFileSync(join(repository, 'build/test-results/test/TEST-Old.xml'), PASSED);
    },
  );
  assert.deepEqual(isolatedRedirected.evidence, ONE);
  assert.deepEqual(readProblems(isolatedRedirected.reports), []);

  // Two tasks writing separate XML folders pass with combined counts.
  const separate = await runOnce(t, gradleCmd, {
    ...gitignore,
    ...plan({
      write: {
        'build/test-results/test/binary/results-generic.bin': 'bin',
        'build/test-results/test/TEST-Unit.xml': PASSED,
        'build/test-results/testNG/binary/results-generic.bin': 'bin',
        'build/test-results/testNG/TEST-Tck.xml': PASSED,
      },
    }),
  });
  assert.deepEqual(separate.evidence, { total: 2, passed: 2, failed: 0, skipped: 0 });
  assert.deepEqual(readProblems(separate.reports), []);

  // Multi-module isolation: a clean sibling module does not mask a colliding module.
  const multi = await runOnce(t, gradleCmd, {
    ...gitignore,
    ...plan({
      write: {
        'core/build/test-results/test/binary/results-generic.bin': 'bin',
        'core/build/test-results/test/TEST-Core.xml': PASSED,
        'extra/build/test-results/test/binary/results-generic.bin': 'bin',
        'extra/build/test-results/testNG/binary/results-generic.bin': 'bin',
        'extra/build/test-results/test/TEST-Extra.xml': PASSED,
      },
    }),
  });
  assert.equal(multi.evidence, 'tool_failed');
  assert.deepEqual(readProblems(multi.reports), [
    'Gradle ran 2 test tasks (test, testNG) in "extra" with binary test results, but XML reports were found in only 1 folder (test); XML reports may be disabled, moved, or overwriting another task\'s folder.',
  ]);

  // A tracked file inside build/test-results/*/binary/ stops the command and is never deleted.
  const trackedBin = await runOnce(t, gradleCmd, {
    'build/test-results/test/binary/keep.bin': 'keep',
    ...plan({ write: { 'build/test-results/test/TEST-Unit.xml': PASSED } }),
  });
  assert.equal(trackedBin.evidence, 'tool_failed');
  assert.equal(
    readFileSync(join(trackedBin.repository, 'build/test-results/test/binary/keep.bin'), 'utf8'),
    'keep',
  );
  assert.equal(git(trackedBin.repository, ['status', '--porcelain']), '');

  // A symlinked binary directory outside the checkout is never followed or deleted.
  const outside = makeHost(t).root;
  const keepOutside = join(outside, 'outside.bin');
  writeFileSync(keepOutside, 'outside');
  const linked = await runOnce(
    t,
    gradleCmd,
    {
      ...gitignore,
      ...plan({
        write: {
          'build/test-results/test/binary/results-generic.bin': 'bin',
          'build/test-results/test/TEST-Unit.xml': PASSED,
        },
      }),
    },
    (repository) => {
      mkdirSync(join(repository, 'build/test-results/linked'), { recursive: true });
      try {
        symlinkSync(
          outside,
          join(repository, 'build/test-results/linked/binary'),
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      } catch {
        // Without symlink permission on Windows, skip the link creation only.
      }
    },
  );
  assert.deepEqual(linked.evidence, ONE);
  assert.equal(existsSync(keepOutside), true);

  // Non-Gradle report patterns ignore unrelated build/test-results/*/binary directories.
  const nonGradle = await runOnce(
    t,
    command({ reports: [{ files: 'target/*.xml' }] }),
    {
      ...gitignore,
      ...plan({ write: { 'target/a.xml': PASSED } }),
    },
    (repository) => {
      mkdirSync(join(repository, 'build/test-results/other/binary'), { recursive: true });
      writeFileSync(join(repository, 'build/test-results/other/binary/results.bin'), 'untouched');
    },
  );
  assert.deepEqual(nonGradle.evidence, ONE);
  assert.equal(
    existsSync(join(nonGradle.repository, 'build/test-results/other/binary/results.bin')),
    true,
  );
});

test('V1.159 trial QA G1-G8: folder counts, pattern shapes, binary XML exclusion, per-module surplus, links, tracked and unreadable binaries', async (t) => {
  const gradleReports = [
    { files: '{module}/build/test-results/test/TEST-*.xml' },
    { files: '{module}/build/test-results/*/TEST-*.xml', optional: true },
  ];
  const gradleCmd = command({ reports: gradleReports });
  const gitignore = { '.gitignore': 'build/\ntarget/\n.temrax/\n' };
  const readIdx = (reportsDir: string, name = 'tests') =>
    readIndex(readFileSync(join(reportsDir, ...indexPath(name).split('/'))), name);

  // G1: Two XML files in one surviving folder + multiple binary files still blocks; disabled 2nd task blocks; nested binary/sub passes.
  const multiXmlCollision = await runOnce(t, gradleCmd, {
    ...gitignore,
    ...plan({
      write: {
        'build/test-results/test/binary/results.bin': 'a',
        'build/test-results/test/binary/output.bin': 'b',
        'build/test-results/testNG/binary/results.bin': 'c',
        'build/test-results/test/TEST-A.xml': PASSED,
        'build/test-results/test/TEST-B.xml': PASSED,
      },
    }),
  });
  assert.equal(multiXmlCollision.evidence, 'tool_failed');
  assert.match(
    readIdx(multiXmlCollision.reports)!.problems[0]!,
    /^Gradle ran 2 test tasks \(test, testNG\) with binary test results, but XML reports were found in only 1 folder \(test\)/u,
  );
  const disabledSecond = await runOnce(t, gradleCmd, {
    ...gitignore,
    ...plan({
      write: {
        'build/test-results/test/binary/results.bin': 'a',
        'build/test-results/test/TEST-A.xml': PASSED,
        'build/test-results/integrationTest/binary/results.bin': 'b',
      },
    }),
  });
  assert.equal(disabledSecond.evidence, 'tool_failed');
  assert.match(
    readIdx(disabledSecond.reports)!.problems[0]!,
    /^Gradle ran 2 test tasks \(integrationTest, test\) with binary test results, but XML reports were found in only 1 folder \(test\)/u,
  );
  const nestedBinSeparate = await runOnce(t, gradleCmd, {
    ...gitignore,
    ...plan({
      write: {
        'build/test-results/test/binary/results.bin': 'a',
        'build/test-results/test/binary/sub/nested.bin': 'b',
        'build/test-results/test/TEST-A.xml': PASSED,
        'build/test-results/testNG/binary/results.bin': 'c',
        'build/test-results/testNG/TEST-B.xml': PASSED,
      },
    }),
  });
  assert.deepEqual(nestedBinSeparate.evidence, { total: 2, passed: 2, failed: 0, skipped: 0 });
  assert.deepEqual(readIdx(nestedBinSeparate.reports)!.problems, []);

  // G2: Root, globstar (**/) and fixed submodule (app/) Gradle patterns detect tasks outside the configured XML folder.
  for (const [pattern, prefix] of [
    ['build/test-results/test/TEST-*.xml', ''],
    ['**/build/test-results/test/TEST-*.xml', ''],
    ['app/build/test-results/test/TEST-*.xml', 'app/'],
  ] as const) {
    const res = await runOnce(
      t,
      command({ reports: [{ files: pattern }] }),
      {
        ...gitignore,
        ...plan({
          write: {
            [`${prefix}build/test-results/test/binary/results.bin`]: 'a',
            [`${prefix}build/test-results/test/TEST-A.xml`]: PASSED,
            [`${prefix}build/test-results/testNG/binary/results.bin`]: 'b',
            [`${prefix}build/test-results/testNG/TEST-B.xml`]: PASSED,
          },
        }),
      },
      prefix === 'app/'
        ? (repository) => {
            mkdirSync(join(repository, 'other/build/test-results/test/binary'), {
              recursive: true,
            });
            writeFileSync(
              join(repository, 'other/build/test-results/test/binary/results.bin'),
              'keep',
            );
          }
        : undefined,
    );
    assert.equal(res.evidence, 'tool_failed', pattern);
    assert.match(readIdx(res.reports)!.problems[0]!, /Gradle ran 2 test tasks \(test, testNG\)/u);
    if (prefix === 'app/') {
      assert.match(readIdx(res.reports)!.problems[0]!, /in "app"/u);
      assert.equal(
        existsSync(join(res.repository, 'other/build/test-results/test/binary/results.bin')),
        true,
      );
    }
  }

  // G3: Recursive build/test-results/**/*.xml ignores XML files placed inside binary/.
  const recursiveCmd = command({ reports: [{ files: '{module}/build/test-results/**/*.xml' }] });
  const xmlInsideBinary = await runOnce(t, recursiveCmd, {
    ...gitignore,
    ...plan({
      write: {
        'build/test-results/test/binary/results.bin': 'a',
        'build/test-results/test/TEST-A.xml': PASSED,
        'build/test-results/testNG/binary/results.bin': 'b',
        'build/test-results/testNG/binary/internal.xml': PASSED,
      },
    }),
  });
  assert.equal(xmlInsideBinary.evidence, 'tool_failed');
  assert.match(
    readIdx(xmlInsideBinary.reports)!.problems[0]!,
    /Gradle ran 2 test tasks \(test, testNG\).*only 1 folder \(test\)/u,
  );
  const xmlOutsideBinary = await runOnce(t, recursiveCmd, {
    ...gitignore,
    ...plan({
      write: {
        'build/test-results/test/binary/results.bin': 'a',
        'build/test-results/test/TEST-A.xml': PASSED,
        'build/test-results/testNG/binary/results.bin': 'b',
        'build/test-results/testNG/TEST-B.xml': PASSED,
      },
    }),
  });
  assert.deepEqual(xmlOutsideBinary.evidence, { total: 2, passed: 2, failed: 0, skipped: 0 });
  assert.deepEqual(readIdx(xmlOutsideBinary.reports)!.problems, []);

  // G4: Cross-module surplus XML in sibling `lib` cannot mask defective nested `services/billing` or zero-XML `worker`.
  const surplusMasked = await runOnce(t, gradleCmd, {
    ...gitignore,
    ...plan({
      write: {
        'lib/build/test-results/test/binary/results.bin': 'a',
        'lib/build/test-results/test/TEST-Lib.xml': PASSED,
        'lib/build/test-results/extra/TEST-Extra.xml': PASSED,
        'services/billing/build/test-results/test/binary/results.bin': 'b',
        'services/billing/build/test-results/testNG/binary/results.bin': 'c',
        'services/billing/build/test-results/test/TEST-Bill.xml': PASSED,
        'worker/build/test-results/test/binary/results.bin': 'd',
      },
    }),
  });
  assert.equal(surplusMasked.evidence, 'tool_failed');
  const multiProblems = readIdx(surplusMasked.reports)!.problems;
  assert.equal(multiProblems.length, 2, JSON.stringify(multiProblems));
  assert.match(multiProblems[0]!, /in "services\/billing".*only 1 folder \(test\)/u);
  assert.match(
    multiProblems[1]!,
    /Gradle task "test" in "worker" wrote binary test results, but no XML/u,
  );
  assert.ok(!multiProblems.some((p) => p.includes('"lib"')));

  // G5: Nested stale binary cleanup keeps build/notes.txt, empty run emits no staleTask problem, {reports} ignores checkout binary/.
  const staleCleaned = await runOnce(
    t,
    gradleCmd,
    {
      ...gitignore,
      ...plan({
        write: {
          'build/test-results/test/binary/results.bin': 'a',
          'build/test-results/test/TEST-A.xml': PASSED,
        },
      }),
    },
    (repository) => {
      mkdirSync(join(repository, 'build/test-results/staleTask/binary/sub'), { recursive: true });
      writeFileSync(join(repository, 'build/test-results/staleTask/binary/results.bin'), 'old');
      writeFileSync(join(repository, 'build/test-results/staleTask/binary/sub/nested.bin'), 'old');
      writeFileSync(join(repository, 'build/test-results/staleTask/TEST-Old.xml'), PASSED);
      writeFileSync(join(repository, 'build/notes.txt'), 'keep');
    },
  );
  assert.deepEqual(staleCleaned.evidence, ONE);
  assert.equal(
    existsSync(join(staleCleaned.repository, 'build/test-results/staleTask/binary/sub/nested.bin')),
    false,
  );
  assert.equal(readFileSync(join(staleCleaned.repository, 'build/notes.txt'), 'utf8'), 'keep');
  const emptyAfterStale = await runOnce(
    t,
    gradleCmd,
    { ...gitignore, ...plan({}) },
    (repository) => {
      mkdirSync(join(repository, 'build/test-results/staleTask/binary'), { recursive: true });
      writeFileSync(join(repository, 'build/test-results/staleTask/binary/results.bin'), 'old');
    },
  );
  assert.equal(emptyAfterStale.evidence, 'tool_failed');
  assert.ok(!readIdx(emptyAfterStale.reports)!.problems.some((p) => p.includes('staleTask')));
  const reportsDirOnly = await runOnce(
    t,
    command({ reports: [{ files: '{reports}/build/test-results/test/TEST-*.xml' }] }),
    {
      ...gitignore,
      ...plan({ write: { '{reports}/build/test-results/test/TEST-A.xml': PASSED } }),
    },
    (repository) => {
      mkdirSync(join(repository, 'build/test-results/test/binary'), { recursive: true });
      writeFileSync(join(repository, 'build/test-results/test/binary/results.bin'), 'keep');
    },
  );
  assert.deepEqual(reportsDirOnly.evidence, ONE);
  assert.equal(
    existsSync(join(reportsDirOnly.repository, 'build/test-results/test/binary/results.bin')),
    true,
  );

  // G6: Tracked binary file refuses before starting command (witness absent, sibling untracked XML untouched).
  const witness = join(makeHost(t).root, 'tracked-witness');
  const tracked = await runOnce(
    t,
    gradleCmd,
    {
      'build/test-results/test/binary/keep.bin': 'keep',
      ...plan({ write: { 'build/test-results/test/TEST-Unit.xml': PASSED }, witness }),
    },
    (repository) => {
      mkdirSync(join(repository, 'build/test-results/old'), { recursive: true });
      writeFileSync(join(repository, 'build/test-results/old/TEST-Old.xml'), PASSED);
    },
  );
  assert.equal(tracked.evidence, 'tool_failed');
  assert.equal(existsSync(witness), false);
  assert.equal(readIdx(tracked.reports)!.exit, null);
  assert.match(readIdx(tracked.reports)!.refusal!, /keep\.bin/u);
  assert.equal(existsSync(join(tracked.repository, 'build/test-results/old/TEST-Old.xml')), true);

  // G7: Parent task junction and POSIX file symlink inside binary/ are never followed, deleted, or counted.
  const outsideParent = makeHost(t).root;
  mkdirSync(join(outsideParent, 'binary/sub'), { recursive: true });
  writeFileSync(join(outsideParent, 'binary/results.bin'), 'outside');
  writeFileSync(join(outsideParent, 'binary/sub/keep.bin'), 'outside');
  const linkedParent = await runOnce(
    t,
    gradleCmd,
    {
      ...gitignore,
      ...plan({
        write: {
          'build/test-results/test/binary/results.bin': 'a',
          'build/test-results/test/TEST-A.xml': PASSED,
        },
      }),
    },
    (repository) => {
      mkdirSync(join(repository, 'build/test-results'), { recursive: true });
      symlinkSync(
        outsideParent,
        join(repository, 'build/test-results/linked'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      if (process.platform !== 'win32') {
        mkdirSync(join(repository, 'build/test-results/filelink/binary'), { recursive: true });
        symlinkSync(
          join(outsideParent, 'binary/results.bin'),
          join(repository, 'build/test-results/filelink/binary/results.bin'),
        );
      }
    },
  );
  assert.deepEqual(linkedParent.evidence, ONE);
  assert.deepEqual(readIdx(linkedParent.reports)!.problems, []);
  assert.equal(existsSync(join(outsideParent, 'binary/results.bin')), true);
  assert.equal(existsSync(join(outsideParent, 'binary/sub/keep.bin')), true);

  // G8: Unreadable binary paths refuse pre-run (witness absent), record post-run problem once across overlapping patterns, and pass on retry.
  const preWitness = join(makeHost(t).root, 'pre-unreadable-witness');
  const preUnread = await unlisted(
    () =>
      runOnce(
        t,
        gradleCmd,
        {
          ...gitignore,
          ...plan({ write: { 'build/test-results/test/TEST-A.xml': PASSED }, witness: preWitness }),
        },
        (repository) => {
          mkdirSync(join(repository, 'build/test-results/oldTask/binary/locked'), {
            recursive: true,
          });
        },
      ),
    Infinity,
  );
  assert.equal(preUnread.evidence, 'tool_failed');
  assert.equal(existsSync(preWitness), false);
  assert.equal(readIdx(preUnread.reports)!.exit, null);
  assert.match(readIdx(preUnread.reports)!.refusal!, /oldTask\/binary\/locked/u);

  for (const cmd of [gradleCmd, recursiveCmd]) {
    const postUnread = await unlisted(
      () =>
        runOnce(t, cmd, {
          ...gitignore,
          ...plan({
            write: {
              'build/test-results/test/TEST-A.xml': PASSED,
              'build/test-results/test/binary/locked/results.bin': 'a',
            },
          }),
        }),
      Infinity,
    );
    assert.equal(postUnread.evidence, 'tool_failed');
    const unreadProblems = readIdx(postUnread.reports)!.problems.filter((p) =>
      p.includes('build/test-results/test/binary/locked'),
    );
    assert.equal(unreadProblems.length, 1, JSON.stringify(readIdx(postUnread.reports)!.problems));
  }

  const retryPass = await unlisted(
    () =>
      runOnce(t, gradleCmd, {
        ...gitignore,
        ...plan({
          write: {
            'build/test-results/test/TEST-A.xml': PASSED,
            'build/test-results/test/binary/locked/results.bin': 'a',
          },
        }),
      }),
    1,
  );
  assert.deepEqual(retryPass.evidence, ONE);
  assert.deepEqual(readIdx(retryPass.reports)!.problems, []);
});
