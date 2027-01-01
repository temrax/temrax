import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { mergeGovernanceSettings, operationSettings, resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { placesOf } from '../src/places.ts';
import { EXIT } from '../src/outcome.ts';
import type { Host } from '../src/host.ts';
import { git, NAME } from './support/gate-world.ts';
import { assertEmptyWorkRoot, share } from '../../supervisor/test/support/work-root.ts';
import { makeHost } from './support/world.ts';
import { DEFAULT_BRANCH_QUERY } from '../../vcs-github/src/answers.ts';
import { defaultBranchAnswer, platform } from '../../vcs-github/test/support/world.ts';

function project(t: TestContext) {
  const { root, host, lines } = makeHost(t);
  const dir = join(root, 'project');
  mkdirSync(dir);
  const path = (name: string) => join(dir, name);
  return {
    path,
    read: (name: string) => readFileSync(path(name), 'utf8'),
    answer: () => JSON.parse(lines.at(-1)!),
    init: () => run(['init', '--repository', dir], host),
    /** Runs a command of this project as its text says, in a client session at that time. */
    type: (command: string, session: string, at: string) =>
      run([...command.split(' ').slice(1), '--repository', dir], {
        ...host,
        environment: { ...host.environment, CLAUDE_CODE_SESSION_ID: session },
        now: () => new Date(at),
      }),
    marks: () => {
      const { sessionMarks } = placesOf(host.home);
      return readdirSync(sessionMarks).map((name) =>
        JSON.parse(readFileSync(join(sessionMarks, name), 'utf8')),
      );
    },
  };
}

const commands = ['temrax-spec', 'temrax-define', 'temrax-ship'].flatMap((name) => [
  `.claude/skills/${name}/SKILL.md`,
  `.agents/skills/${name}/SKILL.md`,
  `.agents/skills/${name}/agents/openai.yaml`,
]);
const files = [
  'temrax.config.json',
  'AGENTS.md',
  'CLAUDE.md',
  '.claude/settings.json',
  ...commands,
];

test('init preserves project text and writes the same single-user files only once', async (t) => {
  const p = project(t);
  const own = '# Project\r\n\r\nKeep this line.';
  for (const name of ['AGENTS.md', 'CLAUDE.md']) writeFileSync(p.path(name), own);
  assert.equal(await p.init(), EXIT.passed);
  const snapshot = files.map(p.read);
  const config = resolveConfig({ project: p.read('temrax.config.json') });
  assert.equal(operationSettings(config).mode, 'single-user');
  assert.equal(evidenceSettings(config).verify.effectLevel, 'required');
  assert.equal(mergeGovernanceSettings(config).gate.effectLevel, 'required');
  assert.ok(p.read('AGENTS.md').startsWith(own));
  assert.match(p.read('AGENTS.md'), /<!-- temrax:start -->[\s\S]+<!-- temrax:end -->/u);
  assert.ok(p.read('CLAUDE.md').startsWith(own));
  assert.match(p.read('CLAUDE.md'), /^@AGENTS\.md\r?$/mu);
  const { deny } = JSON.parse(p.read('.claude/settings.json')).permissions;
  for (const rule of [
    'Read(**/.env*)',
    'Read(**/*.key)',
    'Read(**/auth.json)',
    'Read(**/.local/**)',
  ])
    assert.ok(deny.includes(rule), rule);
  assert.equal(await p.init(), EXIT.passed);
  assert.deepEqual(p.answer().changed, []);
  assert.deepEqual(files.map(p.read), snapshot);
});

test('the three commands are the same for every client and wait for the user', async (t) => {
  const p = project(t);
  assert.equal(await p.init(), EXIT.passed);
  assert.deepEqual(p.answer().changed, files);
  const guard = 'disable-model-invocation: true\n';
  for (const name of ['temrax-spec', 'temrax-define', 'temrax-ship']) {
    const claude = p.read(`.claude/skills/${name}/SKILL.md`);
    const others = p.read(`.agents/skills/${name}/SKILL.md`);
    const [, header, text] = claude.split('---\n');
    assert.match(
      header!,
      /^name: temrax-[a-z]+\ndescription: [^\n]+ Runs only when the user calls it\.\n/u,
    );
    assert.ok(header!.startsWith(`name: ${name}\n`) && header!.endsWith(guard));
    // The same field serves the clients that read the other folder.
    assert.equal(others, claude);
    assert.equal(
      p.read(`.agents/skills/${name}/agents/openai.yaml`),
      'policy:\n  allow_implicit_invocation: false\n',
    );
    assert.match(text!, new RegExp(`^\\n# ${name.slice('temrax-'.length).toUpperCase()}: `, 'u'));
  }
  // Git on Windows can check the files out with other line ends.
  for (const name of files) writeFileSync(p.path(name), p.read(name).replaceAll('\n', '\r\n'));
  assert.equal(await p.init(), EXIT.passed);
  assert.deepEqual(p.answer().changed, []);

  // Each one names what its session works as. Planning has no command that shows its change, so it
  // names the pull request before each place where it stops. The calls, typed as they stand there,
  // leave that role and that pull request.
  git(p.path('.'), ['init', '--quiet', '--initial-branch', 'main']);
  git(p.path('.'), ['add', '--all']);
  git(p.path('.'), ['commit', '--quiet', '-m', 'Set up Temrax']);
  const session = '0a1b2c3d-0000-4000-8000-00000000000a';
  const named = 'temrax observe session --role architect --pull-request <number>';
  for (const [hour, [name, role, stops]] of (
    [
      ['temrax-spec', 'architect', ['Show the owner the']],
      ['temrax-define', 'architect', ['Show the list.', 'Show the draft and stop.']],
      ['temrax-ship', 'implementer', []],
    ] as const
  ).entries()) {
    const text = p.read(`.agents/skills/${name}/SKILL.md`).replace(/\s+/gu, ' ');
    const calls = [...text.matchAll(/temrax observe session [^`]+/gu)].map(([call]) => call);
    const switchRole = 'temrax observe session --role implementer';
    const handoff = name === 'temrax-define';
    assert.deepEqual(calls, [
      `temrax observe session --role ${role}`,
      ...stops.map(() => named),
      ...(handoff ? [switchRole] : []),
    ]);
    if (handoff)
      assert.ok(
        text.includes(
          'Show the draft and stop. Tell the user the next step in a fresh conversation is `/temrax-ship <ID>`. Only if you build this change in the same conversation, first run `temrax observe session --role implementer`.',
        ),
      );
    for (const stop of stops)
      assert.ok(
        text.includes(
          `\`${named}\` with its number, so that this work counts for it, and go on whatever it answers. ${stop}`,
        ),
        stop,
      );
    // The collection that a delivery starts in the background asks for the same three things.
    const collects =
      '`temrax observe --fetch --main refs/remotes/origin/<default branch> --github-repository <owner/repo> --github-pull-request <number>`';
    assert.equal(text.includes(collects), name === 'temrax-ship');
    for (const [minute, call] of calls.entries()) {
      const at = new Date(Date.UTC(2030, 0, 2, hour, minute)).toISOString();
      assert.equal(await p.type(call.replace('<number>', '21'), session, at), EXIT.passed);
      assert.equal(p.answer().session, 'marked');
      assert.deepEqual(
        p.marks().flatMap((mark) => (mark.at === at ? [[mark.role, mark.pullRequest]] : [])),
        [[call === switchRole ? 'implementer' : role, call === named ? 21 : null]],
      );
    }
  }
});

test('setup accepts the same instructions before and after Markdown formatting', async (t) => {
  const p = project(t);
  const path = p.path('AGENTS.md');
  writeFileSync(path, '# Project\n');
  assert.equal(await p.init(), EXIT.passed);
  const formatted = p.read('AGENTS.md');
  const marker = '<!-- temrax:start -->\n';
  assert.ok(formatted.includes(marker + '\n## SHIP'));
  const compact = formatted.replace(marker + '\n', marker);
  for (const text of [compact, formatted, compact.replaceAll('\n', '\r\n')]) {
    writeFileSync(path, text);
    assert.equal(await p.init(), EXIT.passed);
    assert.deepEqual(p.answer().changed, []);
    assert.equal(p.read('AGENTS.md'), text);
  }
  for (const text of [
    compact + formatted,
    formatted.replace('## SHIP', '## Edited'),
    formatted.replace('<!-- temrax:end -->', ''),
  ]) {
    writeFileSync(path, text);
    assert.equal(await p.init(), EXIT.refused);
    assert.equal(p.answer().refusal, 'init_conflict');
    assert.equal(p.read('AGENTS.md'), text);
  }
});

test('init refuses foreign settings or a changed block before writing anything', async (t) => {
  for (const [name, text] of [
    ['temrax.config.json', '{"schemaVersion":5}'],
    ['AGENTS.md', '<!-- temrax:start -->\nProject rule\n<!-- temrax:end -->'],
    ['AGENTS.md', '<!-- temrax:end -->'],
    ['.claude/skills/temrax-spec/SKILL.md', 'Own command'],
    ['.agents/skills/temrax-ship/SKILL.md', 'Own command'],
    ['.agents/skills', 'A file in place of the folder'],
  ] as const) {
    const p = project(t);
    mkdirSync(dirname(p.path(name)), { recursive: true });
    writeFileSync(p.path(name), text);
    assert.equal(await p.init(), EXIT.refused);
    assert.equal(p.answer().refusal, 'init_conflict');
    assert.equal(p.read(name), text);
    assert.deepEqual(
      [...files, '.agents/skills'].filter(
        (f) => existsSync(p.path(f)) && lstatSync(p.path(f)).isFile(),
      ),
      [name],
    );
    // The same project without the foreign file is set up.
    rmSync(p.path(name));
    assert.equal(await p.init(), EXIT.passed);
    assert.deepEqual(p.answer().changed, files);
  }
});

test('setup adds its restrictions to existing Claude settings and keeps every other byte', async (t) => {
  const fresh = project(t);
  assert.equal(await fresh.init(), EXIT.passed);
  const { deny } = JSON.parse(fresh.read('.claude/settings.json')).permissions;
  const listed = (entries: string[], indent: string, end = '\n') =>
    entries.map((entry) => indent + JSON.stringify(entry)).join(',' + end);
  const [first, ...others] = deny as string[];
  const rows: [string, string, string][] = [
    [
      'a list with one of the entries, tabs and Windows line ends',
      `{\r\n\t"model": "opus",\r\n\t"permissions": {\r\n\t\t"deny": [\r\n\t\t\t"Bash(rm:*)",\r\n\t\t\t"${first}"\r\n\t\t],\r\n\t\t"allow": ["Bash(ls:*)"]\r\n\t}\r\n}`,
      `{\r\n\t"model": "opus",\r\n\t"permissions": {\r\n\t\t"deny": [\r\n\t\t\t"Bash(rm:*)",\r\n\t\t\t"${first}",\r\n${listed(others, '\t\t\t', '\r\n')}\r\n\t\t],\r\n\t\t"allow": ["Bash(ls:*)"]\r\n\t}\r\n}`,
    ],
    [
      'no permissions',
      '{\n    "hooks": { "Stop": [] }\n}\n',
      `{\n    "hooks": { "Stop": [] },\n    "permissions": {\n        "deny": [\n${listed(deny, '            ')}\n        ]\n    }\n}\n`,
    ],
    [
      'an empty list',
      '{\n  "permissions": {\n    "deny": []\n  }\n}\n',
      `{\n  "permissions": {\n    "deny": [\n${listed(deny, '      ')}\n    ]\n  }\n}\n`,
    ],
    [
      'one line',
      '{"permissions":{"allow":["a } ] \\" b"]}}',
      `{"permissions":{"allow":["a } ] \\" b"], "deny": ${JSON.stringify(deny)}}}`,
    ],
    ['an empty object', '{}', `{"permissions": ${JSON.stringify({ deny })}}`],
  ];
  for (const [what, before, after] of rows) {
    const p = project(t);
    mkdirSync(p.path('.claude'));
    writeFileSync(p.path('.claude/settings.json'), before);
    assert.equal(await p.init(), EXIT.passed, what);
    assert.equal(p.read('.claude/settings.json'), after, what);
    assert.deepEqual(p.answer().changed, files);
    assert.deepEqual(p.answer().extended, ['.claude/settings.json']);
    assert.equal(p.answer().addByHand, undefined);
    assert.deepEqual(readdirSync(p.path('.claude')).sort(), ['settings.json', 'skills']);
    assert.equal(await p.init(), EXIT.passed);
    assert.deepEqual(p.answer().changed, []);
    assert.equal(p.answer().extended, undefined);
    assert.equal(p.read('.claude/settings.json'), after);
  }
});

test('setup leaves Claude settings of another form alone and names the entries to add', async (t) => {
  for (const text of [
    '[]',
    '{"permissions":[]}',
    '{"permissions":null}',
    '{"permissions":{"deny":"Read(./.env)"}}',
    '{"permissions":{"deny":[1]}}',
    '// Ours\n{}',
    '',
  ]) {
    const p = project(t);
    mkdirSync(p.path('.claude'));
    writeFileSync(p.path('.claude/settings.json'), text);
    assert.equal(await p.init(), EXIT.passed, text);
    assert.equal(p.read('.claude/settings.json'), text);
    const { changed, addByHand } = p.answer();
    assert.deepEqual(
      changed,
      files.filter((name) => name !== '.claude/settings.json'),
    );
    assert.equal(addByHand.file, '.claude/settings.json');
    assert.ok(addByHand.permissions.deny.includes('Read(**/.env*)'));
  }
});

test('one instruction file for all clients under two names gets one section and no import', async (t) => {
  for (const [name, link] of [
    ['AGENTS.md', 'CLAUDE.md'],
    ['CLAUDE.md', 'AGENTS.md'],
  ] as const) {
    const p = project(t);
    writeFileSync(p.path(name), '# Project\n');
    // Git on Windows writes a link as a file that holds the name.
    if (process.platform === 'win32') writeFileSync(p.path(link), name);
    else symlinkSync(name, p.path(link));
    assert.equal(await p.init(), EXIT.passed);
    assert.deepEqual(
      p.answer().changed,
      files.filter((file) => file !== link),
    );
    assert.match(p.read(name), /^# Project\n\n<!-- temrax:start -->[\s\S]+<!-- temrax:end -->\n$/u);
    assert.doesNotMatch(p.read(name), /^@AGENTS\.md$/mu);
    if (process.platform === 'win32') assert.equal(p.read(link), name);
    assert.equal(await p.init(), EXIT.passed);
    assert.deepEqual(p.answer().changed, []);
  }
});

test('setup does not append through a second name for another document', async (t) => {
  const p = project(t);
  const other = p.path('project-notes.md');
  writeFileSync(other, 'Keep these notes.');
  linkSync(other, p.path('AGENTS.md'));
  assert.equal(await p.init(), EXIT.refused);
  assert.equal(p.answer().refusal, 'init_conflict');
  assert.equal(p.read('project-notes.md'), 'Keep these notes.');
  assert.ok(!existsSync(p.path('temrax.config.json')));
});

test('the client directory cannot redirect setup to another folder', async (t) => {
  const p = project(t);
  const outside = p.path('../outside');
  mkdirSync(outside);
  symlinkSync(outside, p.path('.claude'), 'junction');
  assert.equal(await p.init(), EXIT.refused);
  assert.equal(p.answer().refusal, 'init_conflict');
  assert.ok(!existsSync(join(outside, 'settings.json')));
  assert.ok(!existsSync(p.path('AGENTS.md')));
});

test('the generated procedure keeps the evidence inside delivery and selects the Python stack', async (t) => {
  const p = project(t);
  writeFileSync(p.path('pyproject.toml'), '[project]\nname = "toy"\n');
  assert.equal(await p.init(), EXIT.passed);
  assert.equal(p.answer().stack, 'python');
  const config = resolveConfig({ project: p.read('temrax.config.json') });
  assert.equal(evidenceSettings(config).stack.adapter, 'python');
  assert.match(p.read('AGENTS.md'), /temrax deliver/u);
  assert.doesNotMatch(p.read('AGENTS.md'), /--green|--pull-request|--repository-name/u);
  assert.equal(await p.init(), EXIT.passed);
  assert.deepEqual(p.answer().changed, []);
});

test('flag-free init checks the stack, checkout, default branch and launcher before writing', async (t) => {
  const { root, host, lines } = makeHost(t);
  const dir = join(root, 'checkout');
  mkdirSync(dir);
  const local = (...args: string[]) => git(dir, args);
  local('init', '--quiet', '--initial-branch', 'main');
  // What GitHub reports: the name of the default branch and its tip.
  const remote = { name: 'main', tip: '' };
  const service = platform({
    read: () => assert.fail('setup reads no pull request'),
    defaultBranch: () => ({
      exit: 0,
      stdout: defaultBranchAnswer(remote.name, remote.tip, NAME),
    }),
  });
  const workRoot = join(host.home, '.temrax', 'state', 'tmp');
  let launches = 0;
  let launch = false;
  const shown: string[] = [];
  const client: Host = {
    ...host,
    terminal: () => ({
      show: (text) => shown.push(text),
      ask: async () => assert.fail('setup never prompts'),
    }),
    github: () => service.runner,
    execution: (slot) => {
      launches++;
      assert.equal(dirname(dirname(dirname(slot))), workRoot);
      if (!launch) throw new Error('launcher refused');
      return host.execution(slot);
    },
  };
  async function refuse(reason: string) {
    assert.equal(await run(['init'], client), EXIT.refused);
    assert.equal(JSON.parse(lines.at(-1)!).refusal, reason);
    assert.deepEqual(shown, []);
    for (const file of [...files, '.claude', '.agents'])
      assert.equal(existsSync(join(dir, file)), false, file);
  }

  // The test host need not have gh. Supply a real, external executable for its
  // location only. The injected client above records every GitHub request.
  const program =
    process.platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : '/usr/bin/gh';
  const before = process.cwd();
  const original = fs.realpathSync;
  fs.realpathSync = new Proxy(original, {
    apply(fn, self, args) {
      if (args[0] === program) return process.execPath;
      return Reflect.apply(fn, self, args);
    },
  });
  try {
    syncBuiltinESMExports();
    process.chdir(dir);
    // Without any code setup goes on to the checkout, which has no commit yet.
    await refuse('checkout_refused');
    assert.match(JSON.parse(lines.at(-1)!).message, /Make the first commit on "main"/u);
    writeFileSync('main.zig', '');
    await refuse('stack_unknown');
    fs.unlinkSync('main.zig');
    writeFileSync('package.json', '{}');
    writeFileSync('pytest.ini', '[pytest]');
    await refuse('stack_unknown');
    fs.unlinkSync('pytest.ini');
    local('add', 'package.json');
    local('commit', '-qm', 'Start');
    await refuse('checkout_refused');
    assert.deepEqual([...service.calls], []);
    local('remote', 'add', 'origin', 'https://github.com/' + NAME + '.git');
    local('branch', '-m', 'work');
    remote.tip = local('rev-parse', 'HEAD');
    await refuse('base_changed');
    assert.equal(service.calls.length, 1);
    local('branch', '-m', 'main');
    const head = remote.tip;
    remote.tip = 'a'.repeat(40);
    await refuse('base_changed');
    assert.equal(service.calls.length, 2);
    remote.tip = head;
    await refuse('launcher_failed');
    assert.equal(service.calls.length, 3);
    // GitHub names the default branch. A checkout of another branch at the same commit is refused.
    remote.name = 'master';
    await refuse('base_changed');
    assert.equal(service.calls.length, 4);
    remote.name = 'my main';
    await refuse('branch_unsupported');
    assert.equal(service.calls.length, 5);
    remote.name = 'main';
    launch = true;
    // The launcher is now available. The existing root alone must prevent setup.
    const intact = share(workRoot);
    await refuse('launcher_failed');
    assert.equal(service.calls.length, 6);
    assert.equal(launches, 1);
    intact();
    assertEmptyWorkRoot(workRoot);
    fs.renameSync(workRoot, join(root, 'shared'));
    assert.equal(await run(['init'], client), EXIT.passed, lines.at(-1));
    const answer = JSON.parse(lines.at(-1)!);
    assert.equal(answer.hostChecked, true);
    assert.equal(launches, 2);
    assertEmptyWorkRoot(workRoot);
    assert.equal(answer.stack, 'node');
    assert.deepEqual(answer.changed, [...files, '.gitignore']);
    assert.equal(shown.length, 1);
    assert.match(shown[0]!, /review.*setup files/iu);
    assert.ok(files.every((file) => existsSync(join(dir, file))));
    // A matching non-main default branch also passes flag-free setup.
    remote.name = 'master';
    local('branch', '-m', 'master');
    assert.equal(await run(['init'], client), EXIT.passed, lines.at(-1));
    assert.equal(JSON.parse(lines.at(-1)!).hostChecked, true);
    assert.equal(launches, 3);
    // Every question went to the checkout's own repository and wrote nothing.
    const [owner, name] = NAME.split('/');
    const expected = [
      'api',
      'graphql',
      '--hostname',
      'github.com',
      '--include',
      '-f',
      `query=${DEFAULT_BRANCH_QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
    ];
    assert.deepEqual(
      service.calls.map((call) => call.args),
      Array.from({ length: 8 }, () => expected),
    );
  } finally {
    fs.realpathSync = original;
    syncBuiltinESMExports();
    process.chdir(before);
  }
});

for (const [index, digest] of [
  'ad1e967676fe6d039811bd0606b09271a769e2f1580fe64b3c8f27691b0fe778',
  'c3116cc3650c0b8defc07e3d35d2b92cc56dd159768fd6f48616bb1c82a64741',
  'fc53450893235a8b949d923dd34beaeb629bb61d58035f40328b2c8ea5ddc644',
  'f6a7281aedd24923c56758d9c060bd3e4fcb17c1ad5ad4af3f22a49b0c5555c3',
  '0cb0d03abe4287e039a9f9172f24fd26c7bb4f71eb2036a80b157a3437b60501',
  '06d66917789eafc9c42e751b552e687be01fb8b1308a4576c9ed90913198f72a',
].entries()) {
  test(
    'setup renews untouched previous layout ' +
      index +
      ' in place (LF and CRLF) and refuses an edit',
    async (t) => {
      const block = readFileSync(
        new URL('./support/procedure-' + index + '.txt', import.meta.url),
        'utf8',
      )
        .replaceAll('\r\n', '\n')
        .trimEnd();
      assert.equal(createHash('sha256').update(block).digest('hex'), digest);
      for (const eol of ['\n', '\r\n'] as const) {
        const p = project(t);
        const prefix = `# Project${eol}${eol}`;
        const suffix = `${eol}${eol}## Local notes${eol}Keep this.${eol}`;
        const original = prefix + block.replaceAll('\n', eol) + suffix;
        const path = p.path('AGENTS.md');
        writeFileSync(path, original);
        assert.equal(await p.init(), EXIT.passed);
        assert.deepEqual(p.answer().changed, files);
        assert.deepEqual(p.answer().extended, ['AGENTS.md']);
        assert.equal(p.answer().outdated, undefined);
        const updated = p.read('AGENTS.md');
        assert.ok(updated.startsWith(prefix), 'prefix preserved');
        assert.ok(updated.endsWith(suffix), 'suffix preserved');
        assert.ok(
          updated.includes(`.agents/skills/temrax-spec/SKILL.md`),
          'updated to current block',
        );
        assert.ok(
          updated.includes('`python3`/`py -3`/`python` `-m venv`'),
          'advises Windows-valid python venv command',
        );
        assert.ok(!updated.includes('venv --copies'), 'drops broken venv --copies advice');
        if (eol === '\r\n') assert.ok(updated.includes('\r\n## SHIP\r\n'), 'preserved CRLF');
        // Second run is idempotent and reports already set up.
        assert.equal(await p.init(), EXIT.passed);
        assert.deepEqual(p.answer().changed, []);
        assert.equal(p.answer().message, 'Already set up.');
        assert.equal(p.read('AGENTS.md'), updated);
        // Any edit inside the old block is refused without modifying the file.
        const changed = original.replace('Work on', 'Begin on');
        writeFileSync(path, changed);
        assert.equal(await p.init(), EXIT.refused);
        assert.equal(p.answer().refusal, 'init_conflict');
        assert.match(p.answer().message, /AGENTS\.md/u);
        assert.equal(p.read('AGENTS.md'), changed);
      }
    },
  );
}

test('setup without command-line clients still serves desktop apps and npx users', async (t) => {
  const { root, host, lines } = makeHost(t);
  const dir = join(root, 'project');
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), '{}');
  const setup = ['init', '--repository', dir];
  const noClients = {
    ...host,
    environment: { ...host.environment, PATH: '' },
    terminal: () => null,
  };
  assert.equal(await run(setup, noClients), EXIT.passed);
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]!), {
    command: 'init',
    exit: 0,
    stack: 'node',
    hint: cures.noNodeTest,
    clients: [],
    hostChecked: false,
    changed: files,
  });
  for (const file of files) assert.ok(existsSync(join(dir, file)));
  assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8').trim(), '@AGENTS.md');
  const original = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
  const text = original.replace(/\s+/gu, ' ');
  assert.ok(text.includes('npx temrax deliver'));
  assert.ok(text.includes('no local copy'));
  const hints: string[] = [];
  const interactive = {
    ...noClients,
    terminal: () => ({
      show: (line: string) => hints.push(line),
      ask: async () => assert.fail('no input'),
    }),
  };
  assert.equal(await run(setup, interactive), EXIT.passed);
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[1]!).changed, []);
  assert.equal(JSON.parse(lines[1]!).message, 'Already set up.');
  assert.equal(hints.length, 1);
  assert.match(hints[0]!, /^Already set up\./mu);
  assert.match(hints[0]!, /open.*client/iu);
  writeFileSync(
    join(dir, 'AGENTS.md'),
    original.replace('npx temrax deliver', 'different command'),
  );
  assert.equal(await run(setup, interactive), EXIT.refused);
  assert.equal(JSON.parse(lines[2]!).refusal, 'init_conflict');
  assert.equal(hints.length, 1);
});

test('setup preserves the previous SHIP files and refuses edited copies', async (t) => {
  const p = project(t);
  assert.equal(await p.init(), 0);
  const previous = readFileSync(
    new URL('./support/previous-ship.txt', import.meta.url),
    'utf8',
  ).replaceAll('\r\n', '\n');
  const names = ['.claude/skills/temrax-ship/SKILL.md', '.agents/skills/temrax-ship/SKILL.md'];
  for (const name of names)
    writeFileSync(
      p.path(name),
      name.startsWith('.claude')
        ? previous.replace('\n---\n', '\ndisable-model-invocation: true\n---\n')
        : previous,
    );
  assert.equal(await p.init(), 0);
  assert.deepEqual(p.answer().outdated, names);
  assert.equal(p.read(names[1]!), previous);
  writeFileSync(p.path(names[1]!), previous + 'Edited');
  assert.equal(await p.init(), 3);
  assert.equal(p.answer().refusal, 'init_conflict');
});

test('init follows a tracked .claude/skills link inside the repository and skips links elsewhere', async (t) => {
  // 1. Link to a folder inside the repository: follow it and write Claude skills there.
  {
    const { root, host, lines } = makeHost(t);
    const dir = join(root, 'inside-link');
    mkdirSync(join(dir, 'shared', 'skills'), { recursive: true });
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'shared', 'skills', '.gitkeep'), '');
    if (process.platform === 'win32') {
      git(dir, ['init', '--quiet', '--initial-branch', 'main']);
      git(dir, ['config', 'core.symlinks', 'false']);
      const blob = git(dir, ['hash-object', '-w', '--stdin'], '../shared/skills').trim();
      git(dir, ['update-index', '--add', '--cacheinfo', `120000,${blob},.claude/skills`]);
      writeFileSync(join(dir, '.claude', 'skills'), '../shared/skills');
      git(dir, ['add', 'package.json', 'shared/skills/.gitkeep']);
      git(dir, ['commit', '-qm', 'Track .claude/skills link']);
    } else {
      symlinkSync('../shared/skills', join(dir, '.claude', 'skills'));
    }
    assert.equal(await run(['init', '--repository', dir], host), EXIT.passed, lines.at(-1));
    const answer = JSON.parse(lines.at(-1)!);
    assert.equal(answer.notInstalled, undefined);
    for (const name of ['temrax-spec', 'temrax-define', 'temrax-ship']) {
      assert.ok(existsSync(join(dir, 'shared', 'skills', name, 'SKILL.md')));
      assert.ok(answer.changed.includes(`shared/skills/${name}/SKILL.md`));
      assert.ok(existsSync(join(dir, '.agents', 'skills', name, 'SKILL.md')));
    }
    // Second run is idempotent with zero changes.
    assert.equal(await run(['init', '--repository', dir], host), EXIT.passed, lines.at(-1));
    assert.deepEqual(JSON.parse(lines.at(-1)!).changed, []);
  }

  // 2. Link pointing outside the repository, into .git, or to .agents/skills: go on and name what was skipped.
  for (const [label, target, mode] of [
    ['outside', '../../outside-skills', 'outside'],
    ['dot-git', '../.git', 'dot-git'],
    ['dot-git-sub', '../.git/hooks', 'dot-git'],
    ['shared-agents', '../.agents/skills', 'agents'],
  ] as const) {
    const { root, host, lines } = makeHost(t);
    const shown: string[] = [];
    const client: Host = {
      ...host,
      terminal: () => ({
        show: (text) => void shown.push(text),
        ask: async () => assert.fail('setup never prompts'),
      }),
    };
    const dir = join(root, `skip-${label}`);
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{}');
    if (mode === 'outside') {
      mkdirSync(join(root, 'outside-skills'), { recursive: true });
    } else if (mode === 'agents') {
      mkdirSync(join(dir, '.agents', 'skills'), { recursive: true });
      writeFileSync(join(dir, '.agents', 'skills', '.gitkeep'), '');
    } else if (process.platform !== 'win32') {
      git(dir, ['init', '--quiet', '--initial-branch', 'main']);
    }
    if (process.platform === 'win32') {
      git(dir, ['init', '--quiet', '--initial-branch', 'main']);
      git(dir, ['config', 'core.symlinks', 'false']);
      const blob = git(dir, ['hash-object', '-w', '--stdin'], target).trim();
      git(dir, ['update-index', '--add', '--cacheinfo', `120000,${blob},.claude/skills`]);
      writeFileSync(join(dir, '.claude', 'skills'), target);
      git(dir, ['add', 'package.json']);
      if (mode === 'agents') git(dir, ['add', '.agents/skills/.gitkeep']);
      git(dir, ['commit', '-qm', `Track ${label} link`]);
    } else {
      symlinkSync(target, join(dir, '.claude', 'skills'));
    }
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    const answer = JSON.parse(lines.at(-1)!);
    assert.deepEqual(answer.notInstalled, [
      '.claude/skills/temrax-spec/SKILL.md',
      '.claude/skills/temrax-define/SKILL.md',
      '.claude/skills/temrax-ship/SKILL.md',
    ]);
    assert.ok(existsSync(join(dir, 'temrax.config.json')));
    assert.ok(existsSync(join(dir, '.agents', 'skills', 'temrax-ship', 'SKILL.md')));
    if (mode === 'outside') assert.equal(readdirSync(join(root, 'outside-skills')).length, 0);
    if (mode === 'dot-git') {
      assert.equal(existsSync(join(dir, '.git', 'temrax-ship')), false);
      assert.equal(existsSync(join(dir, '.git', 'hooks', 'temrax-ship')), false);
      assert.match(shown.join('\n'), /points into \.git/u);
    }
    assert.match(shown.join('\n'), /did not install \.claude\/skills\/temrax-spec\/SKILL\.md/u);
  }
});

test('V1.148: init follows a tracked .agents/skills link inside the repository and skips links to .claude/skills or elsewhere', async (t) => {
  // 1. AutoGPT shape: .agents/skills links directly to .claude/skills (real directory).
  {
    const { root, host, lines } = makeHost(t);
    const shown: string[] = [];
    const client: Host = {
      ...host,
      terminal: () => ({
        show: (text) => void shown.push(text),
        ask: async () => assert.fail('setup never prompts'),
      }),
    };
    const dir = join(root, 'autogpt-link');
    mkdirSync(join(dir, '.claude', 'skills'), { recursive: true });
    mkdirSync(join(dir, '.agents'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, '.claude', 'skills', '.gitkeep'), '');
    if (process.platform === 'win32') {
      git(dir, ['init', '--quiet', '--initial-branch', 'main']);
      git(dir, ['config', 'core.symlinks', 'false']);
      const blob = git(dir, ['hash-object', '-w', '--stdin'], '../.claude/skills').trim();
      git(dir, ['update-index', '--add', '--cacheinfo', `120000,${blob},.agents/skills`]);
      writeFileSync(join(dir, '.agents', 'skills'), '../.claude/skills');
      git(dir, ['add', 'package.json', '.claude/skills/.gitkeep']);
      git(dir, ['commit', '-qm', 'Track .agents/skills link']);
    } else {
      symlinkSync('../.claude/skills', join(dir, '.agents', 'skills'));
    }
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    const answer = JSON.parse(lines.at(-1)!);
    assert.deepEqual(answer.notInstalled, [
      '.agents/skills/temrax-spec/SKILL.md',
      '.agents/skills/temrax-spec/agents/openai.yaml',
      '.agents/skills/temrax-define/SKILL.md',
      '.agents/skills/temrax-define/agents/openai.yaml',
      '.agents/skills/temrax-ship/SKILL.md',
      '.agents/skills/temrax-ship/agents/openai.yaml',
    ]);
    for (const name of ['temrax-spec', 'temrax-define', 'temrax-ship']) {
      assert.ok(existsSync(join(dir, '.claude', 'skills', name, 'SKILL.md')));
    }
    assert.match(shown.join('\n'), /did not install \.agents\/skills\/temrax-spec\/SKILL\.md/u);
    assert.match(shown.join('\n'), /\.agents\/skills links directly to \.claude\/skills/u);
    // Second run is idempotent with zero changes.
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    assert.deepEqual(JSON.parse(lines.at(-1)!).changed, []);
  }

  // 2. Link to another shared directory inside the repository: follow it.
  {
    const { root, host, lines } = makeHost(t);
    const dir = join(root, 'agents-shared');
    mkdirSync(join(dir, 'shared', 'agent-skills'), { recursive: true });
    mkdirSync(join(dir, '.agents'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'shared', 'agent-skills', '.gitkeep'), '');
    if (process.platform === 'win32') {
      git(dir, ['init', '--quiet', '--initial-branch', 'main']);
      git(dir, ['config', 'core.symlinks', 'false']);
      const blob = git(dir, ['hash-object', '-w', '--stdin'], '../shared/agent-skills').trim();
      git(dir, ['update-index', '--add', '--cacheinfo', `120000,${blob},.agents/skills`]);
      writeFileSync(join(dir, '.agents', 'skills'), '../shared/agent-skills');
      git(dir, ['add', 'package.json', 'shared/agent-skills/.gitkeep']);
      git(dir, ['commit', '-qm', 'Track shared .agents/skills link']);
    } else {
      symlinkSync('../shared/agent-skills', join(dir, '.agents', 'skills'));
    }
    assert.equal(await run(['init', '--repository', dir], host), EXIT.passed, lines.at(-1));
    const answer = JSON.parse(lines.at(-1)!);
    assert.equal(answer.notInstalled, undefined);
    assert.ok(existsSync(join(dir, 'shared', 'agent-skills', 'temrax-ship', 'SKILL.md')));
    assert.ok(
      existsSync(join(dir, 'shared', 'agent-skills', 'temrax-ship', 'agents', 'openai.yaml')),
    );
  }

  // 3. Link pointing outside the repository or into .git: skip safely and write nothing there.
  for (const [label, target] of [
    ['outside', '../../outside-agent-skills'],
    ['dot-git', '../.git'],
  ] as const) {
    const { root, host, lines } = makeHost(t);
    const dir = join(root, `agents-skip-${label}`);
    mkdirSync(join(dir, '.agents'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{}');
    if (label === 'outside') mkdirSync(join(root, 'outside-agent-skills'), { recursive: true });
    else if (process.platform !== 'win32')
      git(dir, ['init', '--quiet', '--initial-branch', 'main']);
    if (process.platform === 'win32') {
      git(dir, ['init', '--quiet', '--initial-branch', 'main']);
      git(dir, ['config', 'core.symlinks', 'false']);
      const blob = git(dir, ['hash-object', '-w', '--stdin'], target).trim();
      git(dir, ['update-index', '--add', '--cacheinfo', `120000,${blob},.agents/skills`]);
      writeFileSync(join(dir, '.agents', 'skills'), target);
      git(dir, ['add', 'package.json']);
      git(dir, ['commit', '-qm', `Track ${label} .agents/skills link`]);
    } else {
      symlinkSync(target, join(dir, '.agents', 'skills'));
    }
    assert.equal(await run(['init', '--repository', dir], host), EXIT.passed, lines.at(-1));
    const answer = JSON.parse(lines.at(-1)!);
    assert.ok(answer.notInstalled.includes('.agents/skills/temrax-ship/SKILL.md'));
    if (label === 'outside') {
      assert.equal(readdirSync(join(root, 'outside-agent-skills')).length, 0);
    }
  }
});

test('init handles uncommitted changes selectively and never lists a file twice', async (t) => {
  const makeRepo = (name: string) => {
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
    writeFileSync(join(dir, 'AGENTS.md'), '# Project rules\n');
    git(dir, ['add', 'package.json', 'AGENTS.md']);
    git(dir, ['commit', '-qm', 'Initial']);
    return { dir, client, lines, shown };
  };

  // 1. Unrelated dirty + untracked files: proceed and explain what verification needs.
  {
    const { dir, client, lines, shown } = makeRepo('unrelated-dirty');
    writeFileSync(join(dir, 'package.json'), '{"name":"demo","version":"1.0.0"}\n');
    writeFileSync(join(dir, 'wip.txt'), 'draft\n');
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed, lines.at(-1));
    const answer = JSON.parse(lines.at(-1)!);
    assert.deepEqual(answer.changed, [...files, '.gitignore']);
    assert.equal(new Set(answer.changed).size, answer.changed.length);
    assert.match(
      answer.note,
      /^Other uncommitted changes are in this folder; commit only these setup files:/u,
    );
    assert.match(answer.note, /Before verification,.*git status.*\.gitignore/u);
    assert.ok(shown.join('\n').includes(answer.note));
    // Second run with unrelated edits still present: already set up, no refusal, no files touched.
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed);
    const second = JSON.parse(lines.at(-1)!);
    assert.deepEqual(second.changed, []);
    assert.equal(second.message, 'Already set up.');
    assert.equal(second.note, undefined);
  }

  // 2. Uncommitted edit in a file init wants to change (AGENTS.md): refuse before writing anything.
  {
    const { dir, client, lines } = makeRepo('target-dirty');
    writeFileSync(join(dir, 'AGENTS.md'), '# Project rules\nUncommitted note.\n');
    assert.equal(await run(['init', '--repository', dir], client), EXIT.refused);
    const answer = JSON.parse(lines.at(-1)!);
    assert.equal(answer.refusal, 'init_conflict');
    assert.match(answer.message, /Uncommitted changes exist in AGENTS\.md\./u);
    assert.equal(existsSync(join(dir, 'temrax.config.json')), false);
    assert.equal(existsSync(join(dir, 'CLAUDE.md')), false);
  }

  // 3. Uncommitted edit outside an already-current Temrax block in AGENTS.md: init does not need
  // to change AGENTS.md, so it does not refuse.
  {
    const { dir, client, lines } = makeRepo('target-already-current');
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-qm', 'Set up Temrax']);
    const updated = readFileSync(join(dir, 'AGENTS.md'), 'utf8') + '\n# Uncommitted project note\n';
    writeFileSync(join(dir, 'AGENTS.md'), updated);
    assert.equal(await run(['init', '--repository', dir], client), EXIT.passed);
    const second = JSON.parse(lines.at(-1)!);
    assert.deepEqual(second.changed, []);
    assert.equal(second.message, 'Already set up.');
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), updated);
  }
});

test('flag-free init explains no repository, no origin, non-GitHub origin, detached HEAD and wrong branch', async (t) => {
  const { root, host, lines, output } = makeHost(t);
  const program =
    process.platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : '/usr/bin/gh';
  const before = process.cwd();
  const original = fs.realpathSync;
  fs.realpathSync = new Proxy(original, {
    apply(fn, self, args) {
      if (args[0] === program) return process.execPath;
      return Reflect.apply(fn, self, args);
    },
  });
  const client: Host = {
    ...host,
    github: () => ({
      run: async () => ({
        exit: 0,
        stdout: Buffer.from(defaultBranchAnswer('main', '0'.repeat(40), NAME)),
      }),
    }),
  };
  try {
    syncBuiltinESMExports();

    // 1. Not a Git repository
    const plain = join(root, 'plain');
    mkdirSync(plain);
    writeFileSync(join(plain, 'package.json'), '{}');
    process.chdir(plain);
    assert.equal(await run(['init'], client), EXIT.refused);
    assert.equal(JSON.parse(lines.at(-1)!).refusal, 'checkout_refused');
    assert.match(JSON.parse(lines.at(-1)!).message, /not a Git repository/u);

    // 2. Git repository without origin
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, ['init', '--quiet', '--initial-branch', 'main']);
    writeFileSync(join(repo, 'package.json'), '{}');
    git(repo, ['add', 'package.json']);
    git(repo, ['commit', '-qm', 'Start']);
    process.chdir(repo);
    assert.equal(await run(['init'], client), EXIT.refused);
    assert.equal(JSON.parse(lines.at(-1)!).refusal, 'checkout_refused');
    assert.match(JSON.parse(lines.at(-1)!).message, /no "origin" remote.*git remote add origin/u);

    // 3. Non-GitHub origin (must not echo credentials or URL)
    const words = ['name-mark', 'word-mark'];
    const remoteCredential = words.join(':');
    git(repo, [
      'remote',
      'add',
      'origin',
      `https://${remoteCredential}@gitlab.example/team/app.git`,
    ]);
    assert.equal(await run(['init'], client), EXIT.passed);
    assert.match(JSON.parse(lines.at(-1)!).note, /main.*not checked/iu);
    assert.doesNotMatch(lines.at(-1)!, /name-mark|word-mark|gitlab\.example/u);
    for (const name of JSON.parse(lines.at(-1)!).changed)
      assert.doesNotMatch(
        readFileSync(join(repo, name), 'utf8'),
        /name-mark|word-mark|gitlab\.example/u,
      );

    // 4. Detached HEAD with GitHub origin
    git(repo, ['remote', 'set-url', 'origin', 'https://github.com/' + NAME + '.git']);
    const head = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['checkout', '--quiet', '--detach', head]);
    assert.equal(await run(['init'], client), EXIT.refused);
    assert.equal(JSON.parse(lines.at(-1)!).refusal, 'checkout_refused');
    assert.match(JSON.parse(lines.at(-1)!).message, /detached HEAD.*git switch main/u);

    // A setting that can start a program is named with the way out.
    git(repo, ['checkout', '--quiet', '-b', 'feature/other']);
    git(repo, ['config', 'core.sshCommand', 'example-ssh']);
    assert.equal(await run(['init'], client), EXIT.refused);
    const { refusal, message } = JSON.parse(lines.at(-1)!);
    assert.deepEqual(
      [refusal, message],
      ['checkout_refused', cures.gitSettings(['core.sshcommand'])],
    );
    assert.equal(await run(['deliver'], client), EXIT.refused);
    assert.equal(JSON.parse(lines.at(-1)!).message, message);
    git(repo, ['config', '--unset', 'core.sshCommand']);
    // A sign-in in its address stays out of the answer.
    const signIn = `url.https://${remoteCredential}@example.invalid/.insteadOf`;
    git(repo, ['config', signIn, 'https://example.invalid/']);
    assert.equal(await run(['init'], client), EXIT.refused);
    const hidden = cures.gitSettings(['url.https://***@example.invalid/.insteadof']);
    assert.equal(JSON.parse(lines.at(-1)!).message, hidden);
    assert.equal(await run(['deliver'], client), EXIT.refused);
    assert.equal(JSON.parse(lines.at(-1)!).message, hidden);
    for (const word of words) assert.ok(!JSON.stringify([lines, output]).includes(word), word);
    git(repo, ['config', '--unset', signIn]);

    // 5. Branch other than default (names both git switch and git pull)
    assert.equal(await run(['init'], client), EXIT.refused);
    assert.equal(JSON.parse(lines.at(-1)!).refusal, 'base_changed');
    assert.match(
      JSON.parse(lines.at(-1)!).message,
      /branch "feature\/other".*"main".*git switch main.*git pull --ff-only/u,
    );

    // 6. On main, but local HEAD differs from GitHub main
    git(repo, ['checkout', '--quiet', 'main']);
    assert.equal(await run(['init'], client), EXIT.refused);
    assert.equal(JSON.parse(lines.at(-1)!).refusal, 'base_changed');
    assert.match(JSON.parse(lines.at(-1)!).message, /git fetch origin.*git pull --ff-only/u);
  } finally {
    fs.realpathSync = original;
    syncBuiltinESMExports();
    process.chdir(before);
  }
});
