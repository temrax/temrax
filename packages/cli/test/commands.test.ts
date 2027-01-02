// The command table, the refusals before any job and the exit codes of a result.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { Result } from '@temrax/schema';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run, USAGE } from '../src/cli.ts';
import { DOCTOR_OPTIONS } from '../src/doctor.ts';
import { vcsDoctorRequest } from '../src/doctor-vcs.ts';
import { verifyDoctorRequest } from '../src/doctor-verify.ts';
import { parseTeamOptions, TEAM_OPTIONS } from '../src/init-team.ts';
import { parseOptions } from '../src/options.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { resultExit } from '../src/route.ts';
import { gitPath, makeWorld } from './support/world.ts';

function lastLine(lines: string[]): Record<string, unknown> {
  return JSON.parse(lines.at(-1)!) as Record<string, unknown>;
}

test('no command prints the usage and exits 0', async (t) => {
  const world = makeWorld(t);
  for (const line of [[], ['help'], ['--help'], ['-h']]) {
    assert.equal(await run(line, world.host), EXIT.passed);
    assert.equal(world.lines.at(-1), USAGE);
  }
  assert.match(world.lines[0]!, /^temrax <command>/u);
});

test('both version flags print the CLI package version even inside another package', (t) => {
  const world = makeWorld(t);
  const decoy = '0.0.0-example';
  writeFileSync(
    join(world.repository, 'package.json'),
    JSON.stringify({ name: 'temrax', version: decoy }),
  );
  // The packed suite redirects both resolutions to the installed package.
  const manifest = fileURLToPath(import.meta.resolve('../package.json'));
  const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
  assert.notEqual(version, decoy);
  const entry = fileURLToPath(import.meta.resolve('../src/main.ts'));
  const invoke = (...args: string[]) =>
    spawnSync(process.execPath, [entry, ...args], {
      cwd: world.repository,
      env: {
        ...process.env,
        HOME: world.home,
        USERPROFILE: world.home,
        npm_package_version: decoy,
      },
      encoding: 'utf8',
      windowsHide: true,
    });
  for (const flag of ['--version', '-v']) {
    const result = invoke(flag);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, version + '\n');
    assert.equal(result.stderr, '');
  }
  const nested = invoke('doctor', '--version');
  assert.equal(nested.status, 3);
  assert.match(nested.stdout, /^[^\r\n]+\n$/u);
  assert.equal(JSON.parse(nested.stdout).refusal, 'invalid_option');
});

test('each command describes its own syntax without touching the host', async (t) => {
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  const world = makeWorld(t);
  const before = world.listing(world.root);
  process.chdir(world.repository);
  const examples = {
    init: '--repository',
    team: 'checkout|check',
    deliver: 'ready',
    agents: '--json',
    keys: '--no-check',
    qa: 'open',
    image: '--image',
    route: '--role',
    doctor: '--git',
    observe: 'hook',
    ui: '--no-open',
    slot: 'run',
    verify: 'plan',
    review: 'status',
    gate: '--pull-request',
    host: 'mark-personal',
  };
  const lines: string[] = [];
  const names = Array.from(USAGE.matchAll(/^  ([a-z]+) +/gmu), (row) => row[1]);
  assert.deepEqual(names.sort(), Object.keys(examples).sort());
  const host = new Proxy(world.host, {
    get(_target, key) {
      assert.equal(key, 'write');
      return (line: string) => lines.push(line);
    },
  });
  for (const [name, example] of Object.entries(examples)) {
    assert.equal(await run([name, '--help'], host), EXIT.passed);
    const usage = lines.pop()!;
    assert.ok(usage.startsWith('temrax ' + name));
    assert.ok(usage.includes(example));
    assert.equal(await run([name, '-h'], host), EXIT.passed);
    assert.equal(lines.pop(), usage);
    assert.equal(lines.length, 0);
  }
  assert.equal(await run(['observe', 'session', '--help'], host), EXIT.passed);
  const sessionUsage = lines.pop()!;
  assert.ok(sessionUsage.startsWith('temrax observe session '), sessionUsage);
  assert.ok(sessionUsage.includes('--role'), sessionUsage);
  assert.ok(sessionUsage.includes('--pull-request'), sessionUsage);
  assert.ok(sessionUsage.includes('--repository'), sessionUsage);
  assert.equal(await run(['observe', 'session', '-h'], host), EXIT.passed);
  assert.equal(lines.pop(), sessionUsage);
  assert.equal(lines.length, 0);
  for (const line of [
    ['init', '--repository', '--help'],
    ['doctor', '--help', '--typo'],
    ['init', '--', '--help'],
    ['init', '--hepl'],
    ['route', '--help', 'extra'],
    ['route', '-h', 'extra'],
    ['route', '--version'],
    ['route', '-v'],
    ['doctor', '--help', '--help'],
    ['doctor', '--git', '--help'],
    ['observe', 'session', '--help', '--typo'],
    ['observe', 'session', '--role', '--help'],
    ['observe', 'session', '--help', '--help'],
  ]) {
    assert.equal(await run(line, host), EXIT.refused);
    assert.equal(lastLine(lines).refusal, 'invalid_option');
  }
  assert.deepEqual(world.listing(world.root), before);
  assert.equal(await run(['render', '--help'], host), EXIT.refused);
  assert.equal(lastLine(lines).refusal, 'unknown_command');
});

test('help starts with no usable system temp folder', (t) => {
  const world = makeWorld(t);
  const before = world.listing(world.root);
  const missing = join(world.root, 'missing');
  for (const args of [['--help'], ['doctor', '--help'], ['observe', 'session', '--help']]) {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../src/main.ts', import.meta.url)), ...args],
      {
        cwd: world.repository,
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          HOME: world.home,
          USERPROFILE: world.home,
          TMP: missing,
          TEMP: missing,
          TMPDIR: missing,
        },
      },
    );
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.ok(
      result.stdout.startsWith(
        args.length === 1 ? USAGE : `temrax ${args.slice(0, -1).join(' ')} `,
      ),
    );
    assert.deepEqual(world.listing(world.root), before);
  }
});

test('help and version flags after the slot separator reach the child unchanged', async (t) => {
  const world = makeWorld(t);
  const flags = ['--help', '-h', '--version', '-v'];
  assert.equal(
    await run(
      [
        'slot',
        'run',
        '--cwd',
        world.root,
        '--',
        process.execPath,
        '-e',
        'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
        '--',
        ...flags,
      ],
      world.host,
    ),
    EXIT.passed,
  );
  assert.deepEqual(JSON.parse(world.output.stdout), flags);
});

test('the command table lists no placeholder and refuses unknown commands', async (t) => {
  const world = makeWorld(t);
  await run(['--help'], world.host);
  assert.doesNotMatch(world.lines[0]!, /\brender\b/);
  for (const args of [['render'], ['deploy', 'private-argument'], ['--versoin']]) {
    const before = world.lines.length;
    assert.equal(await run(args, world.host), 3);
    assert.equal(world.lines.length, before + 1);
    assert.deepEqual(lastLine(world.lines), {
      command: null,
      exit: 3,
      refusal: 'unknown_command',
      message:
        'Temrax is installed. This command is unknown. Run temrax --help to list available commands.',
    });
  }
});

test('options are an allow-list: positional, unknown and repeated options are refused', async (t) => {
  const world = makeWorld(t);
  for (const argv of [
    ['team', 'checkout', '--repository', 'here'],
    ['team', 'check', '--base', 'main'],
    ['route', 'extra'],
    ['route', '--shell', 'value'],
    ['route', '--role=reviewer'],
    ['route', '--role', 'a', '--role', 'b'],
    ['doctor', '--claude'],
    ['ui', 'extra'],
    ['ui', '--shell', 'value'],
    ['ui', '--no-open', '--no-open'],
    // The page asks no service, and `observe` opens no page.
    ['ui', '--github-repository', 'toy-org/toy-repo'],
    ['ui', '--github-pull-request', '1'],
    ['ui', '--fetch'],
    ['ui', '--gh', 'gh'],
    ['ui', '--vcs', 'local', '--gh', 'gh'],
    ['ui', '--ci', 'none'],
    ['ui', '--measurement-line', 'TOY.1'],
    ['ui', '--report-version', '4'],
    ['observe', '--no-open'],
  ]) {
    assert.equal(await run(argv, world.host), EXIT.refused);
    assert.equal(lastLine(world.lines).refusal, 'invalid_option');
  }
  assert.ok(!existsSync(join(placesOf(world.home).state, 'ui')));
});

test('setup refusals give a next step without echoing supplied values', async (t) => {
  const { host, lines, repository, base } = makeWorld(t);
  const hidden = 'PRIVATE_INPUT';
  const cases: [string[], string, RegExp][] = [
    [['init', '--repository', hidden], 'invalid_option', /Use .*absolute path/u],
    [['init', '--repository', hidden, '--repository', hidden], 'invalid_option', /Keep only one/u],
    [['init', '--repository', '--json'], 'invalid_option', /Put the value .*after --repository/u],
    [
      ['doctor', '--vcs', 'local', '--repository', repository],
      'missing_option',
      /Add --pull-request /u,
    ],
    [['init', '--queue'], 'invalid_option', /--team --queue --owner @org\/team/u],
    [['init', '--owner', hidden], 'invalid_option', /Add --team/u],
    [['doctor', '--verify-base', hidden], 'missing_option', /Add --verify-repository /u],
    [
      ['doctor', '--verify-repository', repository, '--verify-base', hidden],
      'invalid_option',
      /git rev-parse --verify/u,
    ],
    [
      ['doctor', '--repository', hidden],
      'invalid_option',
      /--vcs local --repository .* --pull-request /u,
    ],
    [
      ['doctor', '--repository-name', hidden],
      'invalid_option',
      /--vcs github --gh .* --repository-name /u,
    ],
  ];
  const missing: string[][] = [];
  for (const [argv, code, step] of cases) {
    assert.equal(await run(argv, host), 3);
    const { refusal, message } = lastLine(lines);
    assert.equal(refusal, code);
    assert.ok(typeof message === 'string' && !message.includes(hidden));
    if (!step.test(message)) missing.push(argv);
  }
  assert.deepEqual(missing, []);

  const doctor = (...args: string[]) => parseOptions(args, DOCTOR_OPTIONS);
  const verify = doctor(
    '--verify-repository',
    repository,
    '--verify-base',
    base,
    '--git',
    gitPath(),
  );
  assert.equal(verifyDoctorRequest(host, verify)?.base, base);
  const local = doctor('--vcs', 'local', '--repository', repository, '--pull-request', '1');
  assert.ok(vcsDoctorRequest(host, local));
  const github = doctor(
    '--vcs',
    'github',
    '--gh',
    join(repository, 'gh'),
    '--repository-name',
    'org/project',
  );
  assert.ok(vcsDoctorRequest(host, github));
  const team = parseOptions(['--team', '--queue', '--owner', '@org/team'], TEAM_OPTIONS);
  assert.equal(parseTeamOptions(team)?.mode, 'workflow-queue');
});

test('a refusal never repeats a positional value', async (t) => {
  const world = makeWorld(t);
  await run(['route', 'TEMRAX_EXAMPLE_SECRET_VALUE'], world.host);
  assert.ok(!world.lines.join('\n').includes('TEMRAX_EXAMPLE_SECRET_VALUE'));
});

test('route accepts no qa operation', async (t) => {
  const world = makeWorld(t);
  const args = [
    'route',
    '--operation',
    'qa',
    '--repository',
    world.repository,
    '--base',
    world.base,
    '--candidate',
    world.candidate,
    '--role',
    'reviewer',
    '--prompt-file',
    world.file('prompt.txt', 'Check the notes.'),
    '--result',
    join(world.root, 'result.json'),
    '--git',
    gitPath(),
  ];
  assert.equal(await run(args, world.host), EXIT.refused);
  assert.equal(lastLine(world.lines).refusal, 'invalid_option');
});

test('an existing result file is never overwritten', async (t) => {
  const world = makeWorld(t);
  const result = join(world.root, 'result.json');
  writeFileSync(result, '{}');
  const args = [
    'route',
    '--repository',
    world.repository,
    '--base',
    world.base,
    '--candidate',
    world.candidate,
    '--role',
    'reviewer',
    '--prompt-file',
    world.file('prompt.txt', 'Review.'),
    '--result',
    result,
    '--git',
    gitPath(),
  ];
  assert.equal(await run(args, world.host), EXIT.refused);
  assert.equal(lastLine(world.lines).refusal, 'output_exists');
});

test('a configuration the loader refuses stops before any job, naming only the code', async (t) => {
  const world = makeWorld(t, { config: { schemaVersion: 12 } });
  const args = [
    'route',
    '--repository',
    world.repository,
    '--base',
    world.base,
    '--candidate',
    world.candidate,
    '--role',
    'reviewer',
    '--prompt-file',
    world.file('prompt.txt', 'Review.'),
    '--result',
    join(world.root, 'result.json'),
    '--git',
    gitPath(),
  ];
  assert.equal(await run(args, world.host), EXIT.refused);
  assert.equal(lastLine(world.lines).refusal, 'config_refused');
});

const envelope = { schemaVersion: 1, job: 'invented-job', route: 'api-first' } as const;
const binding = null;

test('exit codes: a blocked domain result never reports success', () => {
  const finished = (verdictLine: 'VERDICT: APPROVE' | 'VERDICT: REQUEST_CHANGES') =>
    ({
      ...envelope,
      operation: 'review',
      status: 'finished',
      verdictLine,
      findings: { blocker: 0, major: 0, minor: 0 },
    }) as unknown as Result;
  const report = (reportState: 'finished' | 'owner_needed' | 'blocked') =>
    ({ ...envelope, operation: 'role', status: 'finished', reportState }) as unknown as Result;
  const blocked = {
    ...envelope,
    operation: 'review',
    status: 'blocked',
    cause: 'probe_failed',
    binding,
    attempts: [],
  } as unknown as Result;
  assert.equal(resultExit(finished('VERDICT: APPROVE')), EXIT.passed);
  assert.equal(resultExit(finished('VERDICT: REQUEST_CHANGES')), EXIT.domainBlocked);
  assert.equal(resultExit(report('finished')), EXIT.passed);
  assert.equal(resultExit(report('owner_needed')), EXIT.domainBlocked);
  assert.equal(resultExit(report('blocked')), EXIT.domainBlocked);
  assert.equal(resultExit(blocked), EXIT.jobBlocked);
});

test('an unknown option is named with the options of its command', async (t) => {
  const world = makeWorld(t);
  const refusalOf = async (...argv: string[]) => {
    assert.equal(await run(argv, world.host), EXIT.refused, argv.join(' '));
    const { refusal, message } = lastLine(world.lines);
    assert.equal(refusal, 'invalid_option', argv.join(' '));
    return String(message);
  };
  for (const command of ['qa', 'host unmark'])
    assert.equal(
      await refusalOf(...command.split(' '), '--client'),
      'unknown option --client. This command takes no options.',
    );
  for (const [command, accepted] of [
    ['deliver', '--request-file'],
    ['doctor', '--probe-profiles'],
    ['init', '--test-command'],
    ['agents', '--json'],
    ['agents apply', '--setup'],
    ['route', '--candidate'],
    ['ui', '--no-open'],
    ['observe', '--root'],
    ['observe session', '--role'],
    ['slot status', '--state-dir'],
    ['verify run', '--base'],
    ['review run', '--author'],
    ['review status', '--role'],
    ['gate', '--green'],
    ['host mark-personal', '--subscription'],
  ] as const) {
    const message = await refusalOf(...command.split(' '), '--client', 'value');
    assert.match(message, /^unknown option --client\. This command accepts --/u, command);
    assert.ok(message.split(/[ ,.]+/u).includes(accepted), `${command}: ${message}`);
  }

  // Whatever can hold a key is never repeated.
  const secret = ['sk', 'Ab12', 'invented'].join('-');
  for (const argument of [
    secret,
    `--${secret}`,
    `--role=${secret}`,
    `--client=${secret}`,
    `-k${secret}`,
    `--Token${secret}`,
    `--client\n${secret}`,
  ]) {
    const message = await refusalOf('review', 'run', argument, secret);
    assert.ok(!message.includes('invented'), argument);
  }
  // Digits are a sign of a key and of no option.
  const small = ['sk', '1a2b3c4d'].join('-');
  assert.match(await refusalOf('review', 'run', `--${small}`), /^unknown option\. /u);
  // Nor is a name of one letter, or one longer than 40 with its hyphens, repeated.
  const long = `${'ab-'.repeat(13)}a`;
  for (const [name, isNamed] of [
    ['x', false],
    ['xy', true],
    [long, true],
    [`${long}b`, false],
  ] as const)
    assert.ok(
      (await refusalOf('review', 'run', `--${name}`)).startsWith(
        `unknown option${isNamed ? ` --${name}` : ''}. This command accepts --`,
      ),
      name,
    );
  assert.match(await refusalOf('agents', '--json=true'), /^option --json takes no value\. /u);
  assert.match(
    await refusalOf('review', 'run', `--role=${secret}`),
    /^option --role takes its value after a space, not behind "="\. /u,
  );
  assert.match(
    await refusalOf('review', 'run', `--client=${secret}`),
    /^unknown option --client\. /u,
  );
});

test('verify approve and confirm refuse duplicate --exclude group names', async (t) => {
  const world = makeWorld(t);
  const base = 'b'.repeat(40);
  for (const op of ['approve', 'confirm']) {
    const exit = await run(
      [
        'verify',
        op,
        '--repository',
        world.repository,
        '--base',
        base,
        '--git',
        gitPath(),
        '--approver-profile',
        'alice',
        '--evidence',
        'src/a.ts:1',
        '--exclude',
        'grp',
        '--exclude',
        'grp',
      ],
      world.host,
    );
    assert.equal(exit, EXIT.refused, op);
    const out = lastLine(world.lines);
    assert.equal(out.refusal, 'invalid_option', op);
    assert.equal(out.message, 'option --exclude takes distinct group names', op);
  }
  // Distinct --exclude names pass option validation and move on to VCS checks.
  const distinct = await run(
    [
      'verify',
      'approve',
      '--repository',
      world.repository,
      '--base',
      base,
      '--git',
      gitPath(),
      '--approver-profile',
      'alice',
      '--evidence',
      'src/a.ts:1',
      '--exclude',
      'grp-a',
      '--exclude',
      'grp-b',
    ],
    world.host,
  );
  assert.equal(distinct, EXIT.refused);
  assert.notEqual(lastLine(world.lines).message, 'option --exclude takes distinct group names');
});
