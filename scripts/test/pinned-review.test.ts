// The pinned review starter against real Git repositories in a temporary folder: a bare repository
// stands in for `origin`, so no test reaches the network. Commits, tags and configuration are
// invented for the fixture.
import '../../packages/supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseOptions as parseCliOptions } from '../../packages/cli/src/options.ts';
import { createPrivateFolder, placesOf } from '../../packages/cli/src/places.ts';
import { REVIEW_RUN_OPTIONS, REVIEW_STATUS_OPTIONS } from '../../packages/cli/src/review.ts';
import { executionDefaults } from '../../packages/core/src/execution.ts';
import { openSlots } from '../../packages/slots/src/index.ts';
import { openSlotsWith } from '../../packages/slots/src/slots.ts';
import {
  authorFamily,
  checkRouterInUse,
  hostTriggerSeams,
  choosePath,
  chooseRole,
  codexHomeOf,
  CONFIG_PATH,
  KEEPER_RUNTIME_PATH,
  LAST_ROUTE_ONLY_PIN,
  checkPinHistory,
  parsePin,
  NEUTRAL_ROLE,
  parseOptions,
  PIN_PATH,
  prepare,
  removedFolder,
  repositoryNameOf,
  reviewEnvironment,
  reviewerRoute,
  SLOT_LABEL,
  slotStage,
  STARTER_PATH,
  StarterRefusal,
} from '../pinned-review.ts';
import type { StarterInput } from '../pinned-review.ts';
import { realGitBehind } from '../../packages/supervisor/test/support/real-git.ts';
import { temporary } from '../../packages/supervisor/test/support/temporary.ts';

const STARTER_FILE = fileURLToPath(new URL('../pinned-review.ts', import.meta.url));
const STARTER = readFileSync(STARTER_FILE);
const GIT =
  process.platform === 'win32'
    ? realGitBehind('C:\\Program Files\\Git\\cmd\\git.exe')
    : '/usr/bin/git';

const environment = (): NodeJS.ProcessEnv => {
  const clean: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^GIT_/iu.test(name)) clean[name] = value;
  return {
    ...clean,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture Author',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture Author',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };
};

function git(directory: string, ...args: string[]): string {
  const result = spawnSync(
    GIT,
    ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', '-C', directory, ...args],
    { env: environment(), encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

// An invented review configuration: an OpenAI reviewer for Claude authors, an Anthropic reviewer
// for Codex authors, and the router's stage record.
function config(fields: { stage?: string; claudeReviewer?: string } = {}): string {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      router: {
        assignments: [
          { role: 'review-of-claude', profiles: ['first'] },
          { role: 'review-of-codex', profiles: ['second'] },
        ],
      },
      models: [
        {
          id: 'first',
          provider: fields.claudeReviewer ?? 'openai',
          family: 'gpt',
          model: 'example-model-a',
          effort: 'high',
        },
        {
          id: 'second',
          provider: 'anthropic',
          family: 'claude',
          model: 'example-model-b',
          effort: 'high',
        },
      ],
      delivery: {
        stages: [
          {
            component: 'router',
            stage: fields.stage ?? 'observing',
            date: '2026-01-01',
            evidence: 'invented',
            decision: 'invented',
          },
        ],
      },
    },
    null,
    2,
  )}\n`;
}

// The invented configuration in version 3: slots at the given stage with an execution section.
function configV3(
  fields: { slots?: string; stateDir?: string; load?: number; deadlineMs?: number } = {},
): string {
  const document = JSON.parse(config());
  document.schemaVersion = 3;
  document.execution = {
    slots: {
      load: fields.load ?? 1,
      acquisitionDeadlineMs: fields.deadlineMs ?? 60000,
      stateDir: fields.stateDir ?? 'fixture-reviews',
    },
  };
  document.delivery.stages.push({
    component: 'slots',
    stage: fields.slots ?? 'observing',
    date: '2026-01-01',
    evidence: 'invented',
    decision: 'invented',
  });
  return `${JSON.stringify(document, null, 2)}\n`;
}

// An invented `temrax route` for the tool clone: it notes beside the result path when it ran and
// stays until the test's gate file exists, if the test names one.
const ROUTE = [
  "import { existsSync, writeFileSync } from 'node:fs';",
  "import { dirname, join } from 'node:path';",
  'const args = process.argv.slice(2);',
  "const out = dirname(args[args.indexOf('--result') + 1]);",
  'const startedAt = Date.now();',
  "writeFileSync(join(out, 'route-started'), String(startedAt));",
  'const gate = process.env.FIXTURE_ROUTE_GATE;',
  'const pause = new Int32Array(new SharedArrayBuffer(4));',
  'while (gate && !existsSync(gate) && Date.now() - startedAt < 60000) Atomics.wait(pause, 0, 0, 50);',
  "writeFileSync(join(out, 'route.json'), JSON.stringify({ startedAt, endedAt: Date.now() }));",
  '',
].join('\n');

// The slot code a pinned clone carries, here re-exported from this workspace, and the invented
// route.
const workspace = (path: string) => new URL(`../../${path}`, import.meta.url).href;
const reexport = (path: string) => `export * from '${workspace(path)}';\n`;
const ROUTE_TOOL: Record<string, string> = {
  'package.json': '{ "type": "module" }\n',
  'packages/cli/src/main.ts': ROUTE,
};
const SLOT_TOOL: Record<string, string> = {
  ...ROUTE_TOOL,
  'packages/slots/src/index.ts': reexport('packages/slots/src/index.ts'),
  'packages/core/src/config.ts': reexport('packages/core/src/config.ts'),
  'packages/core/src/execution.ts': reexport('packages/core/src/execution.ts'),
  'packages/cli/src/places.ts': reexport('packages/cli/src/places.ts'),
};

interface Fixture {
  readonly root: string;
  readonly source: string;
  readonly remote: string;
  readonly candidate: string;
  readonly tool: string;
  readonly pinned: string;
  readonly base: string;
  readonly head: string;
  input(fields?: Partial<StarterInput>): StarterInput;
  // The starter's arguments for a Claude author writing to `out`.
  args(out: string, ...extra: string[]): string[];
}

// origin holds main with the pinned commit A and the base B (starter, pin record naming A,
// configuration) and a pin naming A. The candidate C changes pin and configuration;
// the tool clone stands at A, with the given files.
function fixture(
  t: TestContext,
  baseConfig = config(),
  options: {
    tool?: Record<string, string>;
    candidateConfig?: string;
    // The pin tag of the base's pin record; `pin-1` unless the case names another.
    pin?: string;
    // The URL `origin` of the candidate's repository names; the local remote unless given.
    origin?: string;
  } = {},
): Fixture {
  const tag = options.pin ?? 'pin-1';
  const root = mkdtempSync(join(temporary(), 'pinned-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  mkdirSync(source);
  git(root, 'init', '-q', '--bare', remote);
  git(source, 'init', '-q');
  write(source, 'notes.txt', 'pinned state\n');
  // As in the repository, the keeper runtime is installed into the clone and ignored by Git.
  write(source, '.gitignore', 'packages/keeper-win32-x64/runtime/\n');
  for (const [path, content] of Object.entries(options.tool ?? {})) write(source, path, content);
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'pinned');
  const pinned = git(source, 'rev-parse', 'HEAD');
  write(source, STARTER_PATH, STARTER);
  write(source, PIN_PATH, `${JSON.stringify({ schemaVersion: 1, tag, commit: pinned })}\n`);
  write(source, CONFIG_PATH, baseConfig);
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'base');
  const base = git(source, 'rev-parse', 'HEAD');
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '-q', 'origin', 'main');

  const candidate = join(root, 'candidate');
  git(root, 'clone', '-q', remote, candidate);
  // Only the starter's own read of the name sees this URL; nothing fetches from it.
  if (options.origin !== undefined) git(candidate, 'remote', 'set-url', 'origin', options.origin);
  git(candidate, 'checkout', '-q', '-b', 'work');
  write(
    candidate,
    PIN_PATH,
    `${JSON.stringify({ schemaVersion: 1, tag: 'pin-1', commit: base })}\n`,
  );
  write(candidate, CONFIG_PATH, options.candidateConfig ?? config({ claudeReviewer: 'anthropic' }));
  git(candidate, 'commit', '-q', '-am', 'candidate');
  const head = git(candidate, 'rev-parse', 'HEAD');

  const tool = join(root, 'tool');
  git(root, 'clone', '-q', remote, tool);
  git(tool, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', pinned);
  write(tool, KEEPER_RUNTIME_PATH, 'invented runtime\n');
  write(root, 'prompt.md', 'Review the change.\n');
  // The GitHub CLI's place: it must exist, and only the invented tool would ever start it.
  write(root, 'gh-stand-in', 'not a program\n');

  return {
    root,
    source,
    remote,
    candidate,
    tool,
    pinned,
    base,
    head,
    input: (fields = {}) => ({
      author: 'claude',
      repository: candidate,
      base,
      candidate: head,
      promptFile: join(root, 'prompt.md'),
      out: join(root, 'out'),
      tool,
      pullRequest: null,
      authorModel: null,
      profile: null,
      git: GIT,
      gh: join(root, 'gh-stand-in'),
      claude: null,
      codex: null,
      check: true,
      ...fields,
    }),
    args: (out, ...extra) => [
      '--author',
      'claude',
      '--repository',
      candidate,
      '--base',
      base,
      '--candidate',
      head,
      '--prompt-file',
      join(root, 'prompt.md'),
      '--out',
      out,
      '--tool',
      tool,
      '--git',
      GIT,
      '--gh',
      join(root, 'gh-stand-in'),
      ...extra,
    ],
  };
}

interface Started {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

// The real starter in a process of its own, with `home` as the user's home folder (its slot state
// lies below it) and the invented route staying until `gate` exists.
function starter(
  args: readonly string[],
  home: string,
  gate = '',
  extra: NodeJS.ProcessEnv = {},
): Promise<Started> {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^(GIT_|TEMRAX_OBS_)/iu.test(name)) env[name] = value;
  Object.assign(env, { HOME: home, USERPROFILE: home, FIXTURE_ROUTE_GATE: gate, ...extra });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [STARTER_FILE, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

async function until(condition: () => boolean, what: string): Promise<void> {
  for (const start = Date.now(); !condition(); await delay(50))
    if (Date.now() - start > 60000) throw new Error(`timed out waiting for ${what}`);
}

// The user-only state folder below an invented home, as the CLI creates it.
function stateRootOf(home: string): string {
  const stateRoot = placesOf(home).state;
  createPrivateFolder(stateRoot, process.platform, process.env);
  return stateRoot;
}

const fixtureSettings = (slots: Partial<(typeof executionDefaults)['slots']>) => ({
  ...executionDefaults,
  slots: { ...executionDefaults.slots, load: 1, stateDir: 'fixture-reviews', ...slots },
});

function refusal(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof StarterRefusal) return error.code;
    throw error;
  }
  return 'accepted';
}

test('the starter reads pin and configuration at the base and builds its own argument list', (t) => {
  const f = fixture(t);
  const prepared = prepare(f.input(), STARTER);
  assert.deepEqual(prepared.pin, { tag: 'pin-1', commit: f.pinned });
  // The candidate names another pin commit and an Anthropic reviewer for Claude authors; neither
  // reaches the run, since both come from the base.
  assert.equal(prepared.role, 'review-of-claude');
  const argv = prepared.argv;
  assert.equal(argv[0], join(f.tool, 'packages', 'cli', 'src', 'main.ts'));
  assert.equal(argv[1], 'route');
  const option = (name: string) => argv[argv.indexOf(name) + 1];
  assert.equal(option('--route'), 'api-first');
  assert.equal(option('--caller-provider'), 'anthropic');
  assert.equal(option('--role'), 'review-of-claude');
  assert.equal(option('--base'), f.base);
  assert.equal(option('--candidate'), f.head);
  assert.equal(option('--result'), join(f.root, 'out', 'result.json'));
  // Every probe's grammar audit is kept beside the result; the read confinement is the router's
  // default, so the starter passes none.
  assert.equal(option('--probe-record'), join(f.root, 'out', 'probe-record.json'));
  for (const never of [
    '--codex',
    '--config-dir',
    '--launcher',
    '--claude',
    '--codex-home',
    '--read-confinement',
  ])
    assert.ok(!argv.includes(never), never);

  // A Codex author gets the Anthropic reviewer through the given Claude CLI.
  const claudeCli = join(f.root, 'claude.exe');
  const codex = prepare(f.input({ author: 'codex', claude: claudeCli }), STARTER).argv;
  assert.equal(codex[codex.indexOf('--role') + 1], 'review-of-codex');
  assert.equal(
    codex[codex.indexOf('--probe-record') + 1],
    join(f.root, 'out', 'probe-record.json'),
  );
  assert.equal(codex[codex.indexOf('--caller-provider') + 1], 'openai');
  assert.equal(codex[codex.indexOf('--claude') + 1], claudeCli);
  // A reviewer of Anthropic stays on the API, as one of OpenAI does.
  assert.deepEqual(
    codex.flatMap((arg, at) => (arg === '--route' ? [codex[at + 1]] : [])),
    ['api-first'],
  );
  assert.ok(!codex.includes('--codex'));
});

test('an OpenAI reviewer can use a native Windows fallback with a separate home', (t) => {
  const f = fixture(t);
  const executable = join(f.root, 'codex.exe');
  write(f.root, 'codex.exe', 'invented client\n');
  const home = codexHomeOf(join(f.root, 'user'));
  mkdirSync(home, { recursive: true });
  const argv = prepare(f.input({ codex: { executable, home } }), STARTER, 'win32').argv;
  assert.equal(
    refusal(() => prepare(f.input({ codex: { executable, home } }), STARTER, 'linux')),
    'invalid_option',
  );
  const option = (name: string) => argv[argv.indexOf(name) + 1];
  // The job still starts on the API: route, caller and role are those of a Claude author.
  assert.equal(option('--route'), 'api-first');
  assert.equal(option('--caller-provider'), 'anthropic');
  assert.equal(option('--role'), 'review-of-claude');
  assert.deepEqual(argv.slice(argv.indexOf('--codex')), [
    '--codex',
    executable,
    '--codex-home',
    join(f.root, 'user', '.temrax', 'codex-native'),
    '--launcher',
    'native',
  ]);
  for (const never of ['--config-dir', '--claude', '--wsl-distribution'])
    assert.ok(!argv.includes(never), never);

  assert.equal(
    refusal(() =>
      prepare(f.input({ codex: { executable: join(f.root, 'none.exe'), home } }), STARTER, 'win32'),
    ),
    'codex_missing',
  );
  assert.equal(
    refusal(() =>
      prepare(f.input({ codex: { executable, home: join(f.root, 'no-home') } }), STARTER, 'win32'),
    ),
    'codex_home_missing',
  );
  const inCheckout = join(f.candidate, '.temrax', 'codex-native');
  mkdirSync(inCheckout, { recursive: true });
  assert.equal(
    refusal(() => prepare(f.input({ codex: { executable, home: inCheckout } }), STARTER, 'win32')),
    'codex_home_inside_checkout',
  );
  assert.equal(
    refusal(() => prepare(f.input({ codex: { executable, home: f.tool } }), STARTER, 'win32')),
    'codex_home_inside_checkout',
  );
  assert.ok(!existsSync(join(f.root, 'out')));
});

test('a Windows tool clone without the keeper runtime is refused, naming the install step', (t) => {
  const f = fixture(t);
  assert.equal(
    refusal(() => prepare(f.input(), STARTER, 'win32')),
    'accepted',
  );
  rmSync(join(f.tool, KEEPER_RUNTIME_PATH));
  assert.equal(
    refusal(() => prepare(f.input(), STARTER, 'win32')),
    'keeper_runtime_missing',
  );
  // A folder where the interpreter belongs is no runtime either.
  mkdirSync(join(f.tool, KEEPER_RUNTIME_PATH), { recursive: true });
  assert.equal(
    refusal(() => prepare(f.input(), STARTER, 'win32')),
    'keeper_runtime_missing',
  );
  // Other hosts have no such runtime; their keeper needs no install step.
  rmSync(join(f.tool, KEEPER_RUNTIME_PATH), { recursive: true });
  assert.equal(
    refusal(() => prepare(f.input(), STARTER, 'linux')),
    'accepted',
  );
  assert.ok(!existsSync(join(f.root, 'out')));
});

test('a starter or base taken from the pull request is refused', (t) => {
  const f = fixture(t);
  const changed = Buffer.concat([STARTER, Buffer.from('// changed in the pull request\n')]);
  assert.equal(
    refusal(() => prepare(f.input(), changed)),
    'starter_not_from_base',
  );
  // The candidate itself as base: not a commit of main.
  assert.equal(
    refusal(() => prepare(f.input({ base: f.head }), STARTER)),
    'base_not_on_main',
  );
  // A base the candidate does not contain.
  write(f.source, 'later.txt', 'later\n');
  git(f.source, 'add', '.');
  git(f.source, 'commit', '-q', '-m', 'later');
  git(f.source, 'push', '-q', 'origin', 'main');
  git(f.candidate, 'fetch', '-q', 'origin');
  const later = git(f.source, 'rev-parse', 'HEAD');
  assert.equal(
    refusal(() => prepare(f.input({ base: later }), STARTER)),
    'candidate_not_descendant',
  );
});

test('a pin needs no tag but cannot select a commit outside first-parent history', (t) => {
  const f = fixture(t);
  assert.equal(
    refusal(() => prepare(f.input(), STARTER)),
    'accepted',
  );
  const pin = parsePin({ schemaVersion: 2, commit: f.pinned });
  assert.deepEqual(pin, { commit: f.pinned });
  const gitFile = f.input().git;
  checkPinHistory(gitFile, f.source, f.base, pin);
  const tree = git(f.source, 'rev-parse', f.base + '^{tree}');
  const side = git(f.source, 'commit-tree', tree, '-p', f.pinned, '-m', 'side');
  const merge = git(f.source, 'commit-tree', tree, '-p', f.base, '-p', side, '-m', 'merge');
  assert.equal(
    refusal(() => checkPinHistory(gitFile, f.source, merge, { commit: side })),
    'pin_not_on_main',
  );
  checkPinHistory(gitFile, f.source, merge, pin);
  assert.equal(
    refusal(() => parsePin({ schemaVersion: 2, commit: f.pinned, tag: 'pin-1' })),
    'pin_invalid',
  );
});

test('the tool clone must be clean, at the pinned commit and outside the repository', (t) => {
  const f = fixture(t);
  write(f.tool, 'stray.txt', 'not committed\n');
  assert.equal(
    refusal(() => prepare(f.input(), STARTER)),
    'tool_dirty',
  );
  rmSync(join(f.tool, 'stray.txt'));
  git(f.tool, 'checkout', '-q', '--detach', f.base);
  assert.equal(
    refusal(() => prepare(f.input(), STARTER)),
    'tool_head_not_pinned',
  );
  assert.equal(
    refusal(() => prepare(f.input({ tool: join(f.candidate) }), STARTER)),
    'tool_inside_repository',
  );
  assert.equal(
    refusal(() => prepare(f.input({ out: join(f.candidate, 'out') }), STARTER)),
    'out_inside_checkout',
  );
  mkdirSync(join(f.root, 'out'));
  assert.equal(
    refusal(() => prepare(f.input(), STARTER)),
    'out_exists',
  );
});

test('the base configuration must use the router and name a reviewer of the other provider', (t) => {
  const sameFamily = fixture(t, config({ claudeReviewer: 'anthropic' }));
  assert.equal(
    refusal(() => prepare(sameFamily.input(), STARTER)),
    'reviewer_not_allowed',
  );
  const notInUse = fixture(t, config({ stage: 'built' }));
  assert.equal(
    refusal(() => prepare(notInUse.input(), STARTER)),
    'router_not_in_use',
  );
});

test('options are an allow-list with absolute paths and full commit ids', () => {
  const root = process.platform === 'win32' ? 'C:\\fixture' : '/fixture';
  const id = 'a'.repeat(40);
  const good = [
    '--author',
    'claude',
    '--repository',
    join(root, 'r'),
    '--base',
    id,
    '--candidate',
    id,
    '--prompt-file',
    join(root, 'p.md'),
    '--out',
    join(root, 'o'),
    '--tool',
    join(root, 't'),
  ];
  assert.equal(parseOptions(good).author, 'claude');
  assert.equal(parseOptions(good).codex, null);
  // The way of billing is the starter's decision: both values the tool knows are refused here.
  for (const route of ['api-first', 'subscription-only'])
    assert.equal(
      refusal(() => parseOptions([...good, '--route', route])),
      'invalid_option',
      route,
    );
  const refused = (args: string[], platform: NodeJS.Platform = process.platform) =>
    refusal(() => parseOptions(args, platform));

  // The Codex fallback on Windows has its home fixed below the user's home.
  const withCodex = [...good, '--codex', join(root, 'c.exe')];
  assert.deepEqual(parseOptions(withCodex, 'win32', join(root, 'u')).codex, {
    executable: join(root, 'c.exe'),
    home: join(root, 'u', '.temrax', 'codex-native'),
  });
  assert.equal(refused(withCodex, 'linux'), 'invalid_option');
  assert.equal(refused(withCodex, 'darwin'), 'invalid_option');
  assert.equal(
    refused(
      withCodex
        .map((value) => (value === 'claude' ? 'codex' : value))
        .concat('--claude', join(root, 'cl')),
      'win32',
    ),
    'invalid_option',
  );
  assert.equal(refused([...good, '--codex', 'codex.exe'], 'win32'), 'invalid_option');
  assert.equal(refused([...good, '--codex-home', join(root, 'h')], 'win32'), 'invalid_option');
  assert.equal(refused([...good, '--launcher', 'wsl'], 'win32'), 'invalid_option');

  assert.equal(refused([...good, '--config-dir', join(root, 'c')]), 'invalid_option');
  assert.equal(refused([...good, 'positional']), 'invalid_option');
  assert.equal(refused([...good, '--author', 'claude']), 'invalid_option');
  // The client is checked against the base selection, after parsing.
  assert.equal(parseOptions([...good, '--claude', join(root, 'c')]).claude, join(root, 'c'));
  assert.equal(parseOptions([...good, '--profile', 'example-1']).profile, 'example-1');
  for (const id of ['', 'Bad', '-bad', 'bad name', 'a'.repeat(65)])
    assert.equal(refused([...good, '--profile', id]), 'invalid_option');
  assert.equal(refused([...good, '--profile', 'first', '--profile', 'second']), 'invalid_option');
  assert.equal(refused(good.map((arg) => (arg === 'claude' ? 'unknown' : arg))), 'invalid_option');
  assert.equal(refused(good.map((value) => (value === id ? 'abc123' : value))), 'invalid_option');
  assert.equal(
    refused(good.map((value) => (value === join(root, 'r') ? 'relative/path' : value))),
    'invalid_option',
  );
  assert.ok(!existsSync(join(root, 'o')));
});

test('slots: the stage at the base decides; only observing takes a slot and required refuses', (t) => {
  assert.equal(slotStage(JSON.parse(configV3())), 'observing');
  assert.equal(slotStage(JSON.parse(config())), 'not_in_use');
  for (const stage of ['built', 'accepted', 'suspended'])
    assert.equal(slotStage(JSON.parse(configV3({ slots: stage }))), 'not_in_use');
  assert.equal(
    refusal(() => slotStage(JSON.parse(configV3({ slots: 'required' })))),
    'slots_required_unsupported',
  );
  // The last record of slots counts, as for the router.
  const lowered = JSON.parse(configV3());
  lowered.delivery.stages.push({ ...lowered.delivery.stages.at(-1), stage: 'suspended' });
  assert.equal(slotStage(lowered), 'not_in_use');

  // The candidate's stage plan never reaches the starter.
  const observing = fixture(t, configV3(), { candidateConfig: configV3({ slots: 'required' }) });
  assert.equal(prepare(observing.input(), STARTER).slots, 'observing');
  const required = fixture(t, configV3({ slots: 'required' }), { candidateConfig: configV3() });
  assert.equal(
    refusal(() => prepare(required.input(), STARTER)),
    'slots_required_unsupported',
  );
});

test('slots: a second starter waits in arrival order for the slot of the review, then runs', async (t) => {
  // The candidate names another state folder and two slots; the base's settings apply.
  const f = fixture(t, configV3(), {
    tool: SLOT_TOOL,
    candidateConfig: configV3({ stateDir: 'candidate-reviews', load: 2 }),
  });
  const home = join(f.root, 'home');

  // A check takes and frees the slot without running the review.
  const check = await starter(f.args(join(f.root, 'check'), '--check'), home);
  assert.equal(check.status, 0, check.stderr);
  const checked = json(join(f.root, 'check', 'starter.json'));
  assert.equal(checked.slot.outcome, 'held');
  assert.equal(checked.slot.queued, false);
  assert.equal(checked.slot.release, 'released');
  assert.ok(!existsSync(join(f.root, 'check', 'route-started')));

  // The first review stays until the second starter waits in the queue.
  const gate = join(f.root, 'gate');
  const watch = openSlots({ stateRoot: placesOf(home).state, settings: fixtureSettings({}) });
  const first = starter(f.args(join(f.root, 'first')), home, gate);
  await until(() => existsSync(join(f.root, 'first', 'route-started')), 'the first review');
  const pending = starter(f.args(join(f.root, 'second')), home);
  for (const start = Date.now(); (await watch.status()).waiting.length === 0; await delay(50))
    if (Date.now() - start > 60000) throw new Error('timed out waiting for the second starter');
  assert.ok(!existsSync(join(f.root, 'second', 'route-started')));
  writeFileSync(gate, '');
  const [done, second] = await Promise.all([first, pending]);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(second.status, 0, second.stderr);

  const a = json(join(f.root, 'first', 'starter.json'));
  const b = json(join(f.root, 'second', 'starter.json'));
  for (const record of [a, b]) {
    assert.equal(record.slot.stage, 'observing');
    assert.equal(record.slot.outcome, 'held');
    assert.equal(record.slot.stateDir, 'fixture-reviews');
    assert.deepEqual(record.slot.slots, [1]);
    assert.equal(record.slot.release, 'released');
    assert.equal(record.exit, 0);
  }
  assert.equal(a.slot.queued, false);
  assert.equal(b.slot.queued, true);
  assert.ok(b.slot.waitedMs > 0);
  assert.match(second.stdout, /"starter":"waiting_for_slot"/u);
  // The second review ran only after the first ended.
  const ranFirst = json(join(f.root, 'first', 'route.json'));
  const ranSecond = json(join(f.root, 'second', 'route.json'));
  assert.ok(ranSecond.startedAt >= ranFirst.endedAt);

  const execution = join(placesOf(home).state, 'execution');
  assert.ok(existsSync(join(execution, 'fixture-reviews', 'state.json')));
  assert.ok(!existsSync(join(execution, 'candidate-reviews')));
  const state = await watch.status();
  assert.deepEqual([state.holds.length, state.waiting.length], [0, 0]);
});

test('slots: an unreadable slot state never blocks the review; the record says why', async (t) => {
  const f = fixture(t, configV3(), { tool: SLOT_TOOL });
  const home = join(f.root, 'home');
  const folder = join(stateRootOf(home), 'execution', 'fixture-reviews');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'state.json'), 'not a slot record\n');

  const run = await starter(f.args(join(f.root, 'out')), home);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(join(f.root, 'out', 'route.json')));
  const slot = json(join(f.root, 'out', 'starter.json')).slot;
  assert.equal(slot.outcome, 'none');
  assert.equal(slot.reason, 'slot_refused');
  assert.equal(slot.code, 'state_unreadable');
  // The record is left as it was.
  assert.equal(readFileSync(join(folder, 'state.json'), 'utf8'), 'not a slot record\n');
});

test('slots: a hold no path can end never blocks the review; the record names it', async (t) => {
  const f = fixture(t, configV3(), { tool: SLOT_TOOL });
  const home = join(f.root, 'home');
  // A hold whose holder this host cannot judge: an invented identity of the other platform's form.
  const posixForm = ['0'.repeat(8), '0000', '4000', '8000', '0'.repeat(11) + '1'].join('-');
  const foreign = {
    pid: 4242,
    created: process.platform === 'win32' ? `${posixForm}:12345` : `1${'0'.repeat(16)}`,
  };
  const stranger = openSlotsWith(
    { stateRoot: stateRootOf(home), settings: fixtureSettings({}) },
    { identity: { current: () => foreign, state: () => 'unknown' } },
  );
  const stuck = await stranger.acquire({ request: 'load' }, { label: 'invented' });

  const run = await starter(f.args(join(f.root, 'out')), home);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(join(f.root, 'out', 'route.json')));
  const slot = json(join(f.root, 'out', 'starter.json')).slot;
  assert.equal(slot.outcome, 'none');
  assert.equal(slot.reason, 'stuck_hold');
  assert.deepEqual(slot.kept, ['holder_unknown']);
  assert.equal(slot.waitedMs, null);
  // The starter changed nothing of the hold.
  const state = await stranger.status();
  assert.deepEqual(
    state.holds.map((hold) => hold.acquisition),
    [stuck.acquisition],
  );
});

test('slots: past the acquisition deadline the review runs without a slot, recorded', async (t) => {
  const f = fixture(t, configV3({ deadlineMs: 1500 }), { tool: SLOT_TOOL });
  const home = join(f.root, 'home');
  // A living holder: this test process keeps the only slot past the starter's deadline.
  const holder = openSlots({
    stateRoot: stateRootOf(home),
    settings: fixtureSettings({ acquisitionDeadlineMs: 1500 }),
  });
  const held = await holder.acquire({ request: 'load' }, { label: 'invented' });
  try {
    const run = await starter(f.args(join(f.root, 'out')), home);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(existsSync(join(f.root, 'out', 'route.json')));
    const slot = json(join(f.root, 'out', 'starter.json')).slot;
    assert.equal(slot.outcome, 'none');
    assert.equal(slot.reason, 'slot_refused');
    assert.equal(slot.code, 'deadline_passed');
    assert.equal(slot.queued, true);
    assert.ok(slot.waitedMs >= 1500);
  } finally {
    await held.release();
  }
});

test('slots: a pinned clone without slot code, or slots not in use, leave the review as it was', async (t) => {
  const older = fixture(t, configV3(), { tool: ROUTE_TOOL });
  const home = join(older.root, 'home');
  const run = await starter(older.args(join(older.root, 'out')), home);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(join(older.root, 'out', 'route.json')));
  const slot = json(join(older.root, 'out', 'starter.json')).slot;
  assert.equal(slot.outcome, 'none');
  assert.equal(slot.reason, 'slot_code_unavailable');

  const plain = fixture(t, config(), { tool: SLOT_TOOL });
  const plainHome = join(plain.root, 'home');
  const check = await starter(plain.args(join(plain.root, 'out'), '--check'), plainHome);
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(json(join(plain.root, 'out', 'starter.json')).slot, { stage: 'not_in_use' });
  assert.ok(!existsSync(join(plainHome, '.temrax')));
  assert.equal(SLOT_LABEL, 'pinned-review');
});

// The review path (M5.T): the decision from the base alone, the review command's argument list, the
// author set, and a failing review path that never falls back to route. The tool is invented: it
// notes every call with its arguments (and the author set it was handed) in `FIXTURE_CALLS`, and
// answers with the exit `FIXTURE_EXITS` names for the call.
const RECORDING = readFileSync(
  new URL('./support/pinned-review-tool.mjs', import.meta.url),
  'utf8',
);
const REVIEW_TOOL: Record<string, string> = {
  'package.json': '{ "type": "module" }\n',
  'packages/cli/src/main.ts': RECORDING,
};
const GITHUB_ORIGIN = 'https://github.com/example-org/example-repo.git';

// The invented configuration in version 5 with the review path at `review` in the stage plan, or
// without a `review` record when `review` is null. It names the neutral role `review` with both
// profiles under `other-family`; `policy`, `familyMode` and `profiles` vary that role (null drops
// its family policy or its router assignment).
function configV5(
  fields: {
    review?: string | null;
    schemaVersion?: number;
    models?: unknown[];
    policy?: string | null;
    familyMode?: string;
    profiles?: string[] | null;
  } = {},
): string {
  const document = JSON.parse(config());
  document.schemaVersion = fields.schemaVersion ?? 5;
  if (fields.models !== undefined) document.models = fields.models;
  if (fields.profiles !== null)
    document.router.assignments.push({
      role: 'review',
      profiles: fields.profiles ?? ['first', 'second'],
    });
  document.review = {
    familyPolicy: [
      { role: 'review-of-claude', policy: 'other-family' },
      { role: 'review-of-codex', policy: 'other-family' },
      ...(fields.policy === null
        ? []
        : [{ role: 'review', policy: fields.policy ?? 'other-family' }]),
    ],
    ...(fields.familyMode === undefined ? {} : { familyMode: fields.familyMode }),
  };
  if (fields.review !== null)
    document.delivery.stages.push({
      component: 'review',
      stage: fields.review ?? 'observing',
      date: '2026-01-01',
      evidence: 'invented',
      decision: 'invented',
    });
  return `${JSON.stringify(document, null, 2)}\n`;
}

// A fixture of the review path: a review-capable pin, a GitHub origin and the recording tool.
function reviewFixture(
  t: TestContext,
  baseConfig = configV5(),
  options: { pin?: string; origin?: string; candidateConfig?: string } = {},
) {
  return fixture(t, baseConfig, {
    tool: REVIEW_TOOL,
    pin: options.pin ?? 'pin-8',
    origin: options.origin ?? GITHUB_ORIGIN,
    ...(options.candidateConfig === undefined ? {} : { candidateConfig: options.candidateConfig }),
  });
}

const reviewInput = { pullRequest: '42', authorModel: 'example-model-c' };
const reviewArgs = ['--pull-request', '42', '--author-model', 'example-model-c'];

interface Call {
  readonly call: string;
  readonly args: readonly string[];
  readonly authors: unknown;
  /** Every variable named TEMP, TMP or TMPDIR in any spelling, with its value. */
  readonly named: readonly (readonly [string, string])[];
  /** What the folder that `TEMP` names held when the call started, or `null` without one. */
  readonly held: readonly string[] | null;
}

/** What `TEMP`, `TMP` and `TMPDIR`, spelled exactly so, named for a call. */
const temporaryOf = (call: Call) =>
  ['TEMP', 'TMP', 'TMPDIR'].map((name) => call.named.find(([given]) => given === name)?.[1]);

/** A temporary folder for the starter that already holds the work of another program. */
function sharedTemporary(root: string) {
  const own = join(root, 'own');
  mkdirSync(join(own, 'kept'), { recursive: true });
  write(own, 'kept.txt', 'of another program');
  write(own, 'kept/inner.txt', 'and its folder');
  return {
    own,
    environment: { TEMP: own, TMP: own, TMPDIR: own },
    untouched: () => {
      assert.deepEqual(readdirSync(own).sort(), ['kept', 'kept.txt']);
      assert.equal(readFileSync(join(own, 'kept.txt'), 'utf8'), 'of another program');
      assert.equal(readFileSync(join(own, 'kept', 'inner.txt'), 'utf8'), 'and its folder');
    },
  };
}

const calls = (file: string): Call[] =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((text) => JSON.parse(text) as Call)
    : [];

const starterLines = (stdout: string) =>
  stdout
    .split('\n')
    .filter((text) => text.startsWith('{"starter"'))
    .map((text) => JSON.parse(text) as Record<string, unknown>);

test('decision: only a review record in use moves the path, and only with version 5 or later and a pin after pin-7', () => {
  const pin = (tag: string) => ({ tag, commit: 'a'.repeat(40) });
  const decide = (text: string, tag: string) => {
    try {
      return choosePath(JSON.parse(text), pin(tag)).path;
    } catch (error) {
      if (error instanceof StarterRefusal) return error.code;
      throw error;
    }
  };
  // No review record, or one not in use: route, whatever the version and the pin.
  assert.equal(decide(config(), 'pin-8'), 'route');
  assert.equal(decide(configV5({ review: null }), 'pin-8'), 'route');
  for (const stage of ['built', 'accepted', 'suspended'])
    assert.equal(decide(configV5({ review: stage }), 'pin-9'), 'route', stage);
  // In use: version 5 and a pin after pin-7, else refused; never route.
  for (const stage of ['observing', 'required']) {
    assert.equal(decide(configV5({ review: stage }), 'pin-8'), 'review', stage);
    assert.equal(decide(configV5({ review: stage }), 'pin-12'), 'review', stage);
    assert.equal(decide(configV5({ review: stage }), 'pin-7'), 'pin_without_review', stage);
    assert.equal(decide(configV5({ review: stage }), 'pin-1'), 'pin_without_review', stage);
    assert.equal(
      decide(configV5({ review: stage, schemaVersion: 4 }), 'pin-8'),
      'review_unconfigured',
      stage,
    );
    // Version 5 or later: version 6 and a later version take the review path as version 5 does;
    // a missing version is refused as version 4 is.
    assert.equal(decide(configV5({ review: stage, schemaVersion: 6 }), 'pin-8'), 'review', stage);
    assert.equal(decide(configV5({ review: stage, schemaVersion: 7 }), 'pin-13'), 'review', stage);
    const unversioned = JSON.parse(configV5({ review: stage }));
    delete unversioned.schemaVersion;
    assert.equal(decide(JSON.stringify(unversioned), 'pin-8'), 'review_unconfigured', stage);
  }
  // The last review record decides.
  const lowered = JSON.parse(configV5({ review: 'observing' }));
  lowered.delivery.stages.push({ ...lowered.delivery.stages.at(-1), stage: 'suspended' });
  assert.equal(choosePath(lowered, pin('pin-8')).path, 'route');
  assert.equal(LAST_ROUTE_ONLY_PIN, 7);
});

test('review preparation keeps the version 9 stages and arguments at version 10', (t) => {
  const commands = (schemaVersion: number) => {
    const document = JSON.parse(configV5({ schemaVersion }));
    document.delivery.stages[0].stage = 'required';
    const slots = JSON.parse(configV3());
    document.execution = slots.execution;
    document.delivery.stages.push(slots.delivery.stages.at(-1));
    const f = reviewFixture(t, JSON.stringify(document));
    const prepared = prepare(f.input(reviewInput), STARTER);
    assert.deepEqual(prepared.decision, {
      path: 'review',
      reviewStage: 'observing',
      schemaVersion,
      pin: 'pin-8',
    });
    assert.equal(prepared.role, 'review');
    assert.equal(prepared.slots, 'observing');
    assert.ok(prepared.checkArgv);
    // Each checkout has its own temporary root. Compare every other argument literally.
    const normalize = (args: readonly string[]) =>
      args.map((arg) => arg.replace(realpathSync(f.root), '<root>').replace(f.root, '<root>'));
    return [normalize(prepared.argv), normalize(prepared.checkArgv)];
  };
  assert.deepEqual(commands(10), commands(9));
});

test('review path: the starter builds the review command line, the status check and the author set', (t) => {
  const f = reviewFixture(t);
  const prepared = prepare(f.input(reviewInput), STARTER);
  assert.deepEqual(prepared.decision, {
    path: 'review',
    reviewStage: 'observing',
    schemaVersion: 5,
    pin: 'pin-8',
  });
  const cli = join(f.tool, 'packages', 'cli', 'src', 'main.ts');
  const target = [
    '--vcs',
    'github',
    '--gh',
    join(f.root, 'gh-stand-in'),
    '--repository',
    realpathSync(f.candidate),
    '--repository-name',
    'example-org/example-repo',
    '--pull-request',
    '42',
    '--role',
    'review',
    '--git',
    GIT,
    '--authors',
    join(f.root, 'out', 'authors.json'),
  ];
  assert.deepEqual(prepared.argv, [
    cli,
    'review',
    'run',
    ...target,
    '--prompt-file',
    join(f.root, 'prompt.md'),
    '--result',
    join(f.root, 'out', 'result.json'),
    '--answer',
    join(f.root, 'out', 'answer.md'),
    '--route',
    'api-first',
    '--caller-provider',
    'anthropic',
  ]);
  assert.deepEqual(prepared.checkArgv, [cli, 'review', 'status', ...target]);
  // The author set is bound to the candidate; its family is the one of the author's provider.
  assert.deepEqual(prepared.authors, {
    candidate: f.head,
    entries: [{ kind: 'author', family: 'claude', model: 'example-model-c' }],
  });
  // A Codex author: the same role, the Anthropic reviewer through the Claude CLI, its family the
  // OpenAI one.
  const claudeCli = join(f.root, 'claude.exe');
  const codex = prepare(f.input({ ...reviewInput, author: 'codex', claude: claudeCli }), STARTER);
  assert.equal(codex.role, 'review');
  assert.equal(codex.argv[codex.argv.indexOf('--role') + 1], 'review');
  assert.equal(codex.checkArgv![codex.checkArgv!.indexOf('--role') + 1], 'review');
  assert.equal(codex.argv[codex.argv.indexOf('--caller-provider') + 1], 'openai');
  assert.deepEqual(codex.argv.slice(-2), ['--claude', claudeCli]);
  assert.equal(codex.authors?.entries[0]?.family, 'gpt');
  // The route path's own options never reach the review command.
  for (const never of ['--base', '--candidate', '--probe-record', '--config-dir'])
    assert.ok(!prepared.argv.includes(never), never);
});

test('review path: the argument lists are what the CLI of the merged main reads', (t) => {
  const f = reviewFixture(t);
  const prepared = prepare(f.input(reviewInput), STARTER);
  const run = parseCliOptions(prepared.argv.slice(3), REVIEW_RUN_OPTIONS);
  assert.equal(run.value('--vcs'), 'github');
  assert.equal(run.value('--authors'), join(f.root, 'out', 'authors.json'));
  assert.equal(run.value('--pull-request'), '42');
  const status = parseCliOptions(prepared.checkArgv!.slice(3), REVIEW_STATUS_OPTIONS);
  assert.equal(status.value('--repository-name'), 'example-org/example-repo');
  assert.equal(status.value('--authors'), run.value('--authors'));
  // Twin: the route path's list is no review command line.
  const route = prepare(fixture(t).input(), STARTER).argv;
  assert.throws(() => parseCliOptions(route.slice(2), REVIEW_RUN_OPTIONS));
});

test('review path: its inputs are required there and refused in another form', (t) => {
  const f = reviewFixture(t);
  assert.equal(
    refusal(() => prepare(f.input({ pullRequest: '42' }), STARTER)),
    'review_input_missing',
  );
  assert.equal(
    refusal(() => prepare(f.input({ authorModel: 'example-model-c' }), STARTER)),
    'review_input_missing',
  );
  assert.equal(
    refusal(() => prepare(f.input({ ...reviewInput, gh: join(f.root, 'no-gh') }), STARTER)),
    'gh_missing',
  );
  assert.equal(
    refusal(() => prepare(f.input(reviewInput), STARTER)),
    'accepted',
  );
  // The route path needs neither: the twin without them is accepted.
  const route = fixture(t);
  assert.equal(
    refusal(() => prepare(route.input(), STARTER)),
    'accepted',
  );
  // Another host than github.com, or no repository URL, refuses; the SSH form is read too.
  for (const [origin, answer] of [
    ['https://example.invalid/example-org/example-repo.git', 'origin_not_github'],
    ['file:///srv/example-repo.git', 'origin_not_github'],
    ['git@github.com:example-org/example-repo.git', 'accepted'],
  ] as const) {
    const other = reviewFixture(t, configV5(), { origin });
    assert.equal(
      refusal(() => prepare(other.input(reviewInput), STARTER)),
      answer,
      origin,
    );
  }
  assert.equal(
    repositoryNameOf('https://github.com/example-org/example-repo/'),
    'example-org/example-repo',
  );
  // No model family of the author's provider, or two, refuses; one passes.
  const document = JSON.parse(configV5());
  const second = { ...document.models[1], id: 'third', family: 'h' };
  const two = reviewFixture(t, configV5({ models: [...document.models, second] }));
  assert.equal(
    refusal(() => prepare(two.input(reviewInput), STARTER)),
    'author_family_unknown',
  );
  assert.equal(authorFamily(document, 'claude'), 'claude');
  assert.equal(
    refusal(() => authorFamily({ ...document, models: [document.models[0]] }, 'claude')),
    'author_family_unknown',
  );
  assert.throws(() => parseOptions([...f.args(join(f.root, 'x')), '--pull-request', '0']));
  assert.throws(() => parseOptions([...f.args(join(f.root, 'x')), '--author-model', 'a b']));
});

test('review path: a base naming it with a route-only pin or before version 5 refuses before any tool check', (t) => {
  const old = reviewFixture(t, configV5(), { pin: 'pin-7' });
  assert.equal(
    refusal(() => prepare(old.input(reviewInput), STARTER)),
    'pin_without_review',
  );
  const v4 = reviewFixture(t, configV5({ schemaVersion: 4 }));
  assert.equal(
    refusal(() => prepare(v4.input(reviewInput), STARTER)),
    'review_unconfigured',
  );
  // Twin: the same pin without a review record in the stage plan runs route.
  const route = reviewFixture(t, configV5({ review: null }), { pin: 'pin-7' });
  const prepared = prepare(route.input(), STARTER);
  assert.equal(prepared.decision.path, 'route');
  assert.equal(prepared.argv[1], 'route');
  assert.equal(prepared.checkArgv, null);
  assert.equal(prepared.authors, null);
});

test('review path: the candidate never decides it, in either direction', (t) => {
  // The candidate names the review path; the base does not: route.
  const toReview = reviewFixture(t, configV5({ review: null }), {
    candidateConfig: configV5({ review: 'required' }),
  });
  assert.equal(prepare(toReview.input(reviewInput), STARTER).decision.path, 'route');
  // The base names it; the candidate drops it: review.
  const toRoute = reviewFixture(t, configV5(), { candidateConfig: configV5({ review: null }) });
  assert.equal(prepare(toRoute.input(reviewInput), STARTER).decision.path, 'review');
});

test('review path: the review writes through the pinned review command, hands it the author set, and never starts route', async (t) => {
  const f = reviewFixture(t);
  const home = join(f.root, 'home');
  const record = join(f.root, 'calls.jsonl');
  const shared = sharedTemporary(f.root);
  const run = await starter(f.args(join(f.root, 'out'), ...reviewArgs), home, '', {
    FIXTURE_CALLS: record,
    FIXTURE_EXITS: '{}',
    ...shared.environment,
  });
  assert.equal(run.status, 0, run.stderr);
  const [only, ...rest] = calls(record);
  assert.equal(only?.call, 'review run');
  assert.deepEqual(rest, []);
  // The reviewer is of OpenAI: the review keeps the temporary folder the starter had.
  assert.deepEqual(temporaryOf(only!), [shared.own, shared.own, shared.own]);
  assert.ok(!('temporaryFolder' in json(join(f.root, 'out', 'starter.json'))));
  assert.deepEqual(only?.authors, {
    candidate: f.head,
    entries: [{ kind: 'author', family: 'claude', model: 'example-model-c' }],
  });
  const written = json(join(f.root, 'out', 'starter.json'));
  assert.equal(written.path, 'review');
  assert.equal(written.decision.reviewStage, 'observing');
  assert.equal(written.authors, join(f.root, 'out', 'authors.json'));
  assert.equal(written.exit, 0);
  assert.equal(written.failure, null);
  assert.deepEqual(starterLines(run.stdout), []);

  // A verdict that asks for changes is the review's answer, not a failure of the path.
  const changes = reviewFixture(t);
  const asked = await starter(changes.args(join(changes.root, 'out'), ...reviewArgs), home, '', {
    FIXTURE_CALLS: join(changes.root, 'calls.jsonl'),
    FIXTURE_EXITS: '{"review run":1}',
  });
  assert.equal(asked.status, 1, asked.stderr);
  assert.equal(json(join(changes.root, 'out', 'starter.json')).failure, null);
});

test('review path: a failing review command is refused with a code and no fallback to route', async (t) => {
  for (const exit of [2, 3, 4]) {
    const f = reviewFixture(t);
    const record = join(f.root, 'calls.jsonl');
    const run = await starter(
      f.args(join(f.root, 'out'), ...reviewArgs),
      join(f.root, 'home'),
      '',
      {
        FIXTURE_CALLS: record,
        FIXTURE_EXITS: JSON.stringify({ 'review run': exit }),
      },
    );
    assert.equal(run.status, exit, run.stderr);
    assert.deepEqual(
      calls(record).map((entry) => entry.call),
      ['review run'],
      `exit ${exit}`,
    );
    assert.deepEqual(starterLines(run.stdout), [{ starter: 'review_path_failed', exit }]);
    const written = json(join(f.root, 'out', 'starter.json'));
    assert.equal(written.failure, 'review_path_failed');
    assert.equal(written.exit, exit);
  }
  // Twin: the same failing tool on the route path is the route's own exit, with no such line.
  const route = fixture(t, config(), { tool: REVIEW_TOOL });
  const record = join(route.root, 'calls.jsonl');
  const run = await starter(route.args(join(route.root, 'out')), join(route.root, 'home'), '', {
    FIXTURE_CALLS: record,
    FIXTURE_EXITS: '{"route":2}',
  });
  assert.equal(run.status, 2, run.stderr);
  assert.deepEqual(
    calls(record).map((entry) => entry.call),
    ['route'],
  );
  assert.deepEqual(starterLines(run.stdout), []);
  assert.equal(json(join(route.root, 'out', 'starter.json')).path, 'route');
});

test('review path: --check reads through the pinned review status and runs no review', async (t) => {
  const f = reviewFixture(t);
  const record = join(f.root, 'calls.jsonl');
  const check = await starter(
    f.args(join(f.root, 'out'), ...reviewArgs, '--check'),
    join(f.root, 'home'),
    '',
    { FIXTURE_CALLS: record, FIXTURE_EXITS: '{}' },
  );
  assert.equal(check.status, 0, check.stderr);
  const [only, ...rest] = calls(record);
  assert.equal(only?.call, 'review status');
  assert.deepEqual(rest, []);
  assert.deepEqual(only?.authors, {
    candidate: f.head,
    entries: [{ kind: 'author', family: 'claude', model: 'example-model-c' }],
  });
  const [checked] = starterLines(check.stdout);
  assert.equal(checked?.starter, 'checked');
  assert.equal(checked?.path, 'review');

  // A status that refuses is a failing review path; the check says so with the status's exit.
  const failing = reviewFixture(t);
  const failed = await starter(
    failing.args(join(failing.root, 'out'), ...reviewArgs, '--check'),
    join(failing.root, 'home'),
    '',
    { FIXTURE_CALLS: join(failing.root, 'calls.jsonl'), FIXTURE_EXITS: '{"review status":3}' },
  );
  assert.equal(failed.status, 3, failed.stderr);
  assert.deepEqual(starterLines(failed.stdout)[0], { starter: 'review_path_failed', exit: 3 });

  // Twin: --check on the route path starts nothing.
  const route = fixture(t, config(), { tool: REVIEW_TOOL });
  const routeRecord = join(route.root, 'calls.jsonl');
  const routeCheck = await starter(
    route.args(join(route.root, 'out'), '--check'),
    join(route.root, 'home'),
    '',
    { FIXTURE_CALLS: routeRecord, FIXTURE_EXITS: '{}' },
  );
  assert.equal(routeCheck.status, 0, routeCheck.stderr);
  assert.deepEqual(calls(routeRecord), []);
});

// The review path uses the shared role. Route uses one role per author.
test('role: a Claude and a Codex author both get review on the review path, the route path keeps theirs', (t) => {
  const f = reviewFixture(t);
  const claudeCli = join(f.root, 'claude.exe');
  const byAuthor = {
    claude: prepare(f.input(reviewInput), STARTER),
    codex: prepare(f.input({ ...reviewInput, author: 'codex', claude: claudeCli }), STARTER),
  };
  for (const [author, prepared] of Object.entries(byAuthor)) {
    assert.equal(prepared.role, NEUTRAL_ROLE, author);
    for (const argv of [prepared.argv, prepared.checkArgv!])
      assert.equal(argv[argv.indexOf('--role') + 1], 'review', author);
  }
  assert.equal(NEUTRAL_ROLE, 'review');
  // The caller follows the author. The client follows the first eligible profile.
  const caller = (argv: readonly string[]) => argv[argv.indexOf('--caller-provider') + 1];
  assert.equal(caller(byAuthor.claude.argv), 'anthropic');
  assert.equal(caller(byAuthor.codex.argv), 'openai');
  assert.ok(!byAuthor.claude.argv.includes('--claude'));

  // Twin: a base of a route-only pin, before version 5 and with no review record, runs route with
  // each author's own role, though the same file names the role review.
  const route = reviewFixture(t, configV5({ review: null, schemaVersion: 4 }), { pin: 'pin-7' });
  const routeRoles = {
    claude: prepare(route.input(), STARTER),
    codex: prepare(route.input({ author: 'codex', claude: claudeCli }), STARTER),
  };
  assert.equal(routeRoles.claude.decision.path, 'route');
  assert.equal(routeRoles.claude.role, 'review-of-claude');
  assert.equal(routeRoles.codex.role, 'review-of-codex');
  for (const [author, prepared] of Object.entries(routeRoles)) {
    assert.equal(prepared.argv[1], 'route', author);
    assert.equal(prepared.argv[prepared.argv.indexOf('--role') + 1], `review-of-${author}`, author);
  }
});

test('role: the review path judges the role it passes, and the old roles do not count there', () => {
  const decide = (text: string, author: 'claude' | 'codex', path: 'route' | 'review') => {
    try {
      return chooseRole(JSON.parse(text), author, path);
    } catch (error) {
      if (error instanceof StarterRefusal) return error.code;
      throw error;
    }
  };
  // The fixture lists the OpenAI profile first and the Anthropic profile second.
  assert.equal(decide(configV5(), 'claude', 'review'), 'review');
  assert.equal(decide(configV5(), 'codex', 'review'), 'review');
  // Only the Anthropic profile: nothing is left for a Claude author; a Codex author keeps it.
  assert.equal(
    decide(configV5({ profiles: ['second'] }), 'claude', 'review'),
    'reviewer_not_allowed',
  );
  assert.equal(decide(configV5({ profiles: ['second'] }), 'codex', 'review'), 'review');
  // A profile left for the author that is no model of the other provider, or names no model.
  const document = JSON.parse(configV5());
  const third = { ...document.models[0], id: 'third', provider: 'example-provider', family: 'h' };
  const withThird = { models: [...document.models, third] };
  assert.equal(
    decide(configV5({ ...withThird, profiles: ['first', 'second', 'third'] }), 'claude', 'review'),
    'reviewer_not_allowed',
  );
  assert.equal(
    decide(configV5({ ...withThird, profiles: ['first', 'second'] }), 'claude', 'review'),
    'review',
  );
  assert.equal(
    decide(configV5({ profiles: ['first', 'ghost'] }), 'claude', 'review'),
    'reviewer_not_allowed',
  );
  assert.equal(decide(configV5({ profiles: null }), 'claude', 'review'), 'reviewer_not_allowed');
  // The author's own role decides nothing on the review path: a route role that would refuse
  // leaves the review path's answer as it is, and the route path's answer follows it.
  const badRoute = JSON.parse(configV5());
  badRoute.router.assignments[0].profiles = ['second'];
  const badRouteText = JSON.stringify(badRoute);
  assert.equal(decide(badRouteText, 'claude', 'review'), 'review');
  assert.equal(decide(badRouteText, 'claude', 'route'), 'reviewer_not_allowed');
  assert.equal(decide(configV5(), 'claude', 'route'), 'review-of-claude');
  // The author's family comes first.
  assert.equal(
    decide(configV5({ models: [document.models[0]] }), 'claude', 'review'),
    'author_family_unknown',
  );
});

test('role: a base whose review role has no other-family policy in the cross-family mode refuses, and nothing starts', async (t) => {
  for (const [fields, answer] of [
    [{ policy: null }, 'review_role_unconfigured'],
    [{ policy: 'any' }, 'review_role_unconfigured'],
    [{ policy: 'other-model' }, 'review_role_unconfigured'],
    [{ familyMode: 'single-family' }, 'review_role_unconfigured'],
    [{ profiles: null }, 'reviewer_not_allowed'],
    // Twins: the policy and the cross-family mode named.
    [{ familyMode: 'cross-family' }, 'accepted'],
    [{}, 'accepted'],
  ] as const) {
    const f = reviewFixture(t, configV5(fields));
    assert.equal(
      refusal(() => prepare(f.input(reviewInput), STARTER)),
      answer,
      JSON.stringify(fields),
    );
  }
  // Through the starter: refused with exit 3 before any slot, call or output folder; the author's
  // role, valid at this base, is never taken instead, and route never starts. The same for --check.
  for (const extra of [[], ['--check']]) {
    const f = reviewFixture(t, configV5({ policy: null }));
    const record = join(f.root, 'calls.jsonl');
    const run = await starter(
      f.args(join(f.root, 'out'), ...reviewArgs, ...extra),
      join(f.root, 'home'),
      '',
      {
        FIXTURE_CALLS: record,
        FIXTURE_EXITS: '{}',
      },
    );
    assert.equal(run.status, 3, run.stderr);
    assert.deepEqual(calls(record), [], extra.join(' '));
    assert.equal(starterLines(run.stdout)[0]?.code, 'review_role_unconfigured');
    assert.ok(!existsSync(join(f.root, 'out')));
    assert.ok(!existsSync(join(f.root, 'home', '.temrax')));
  }
});

test('the detached collector checks the protected pin again before starting a client', (t) => {
  const f = fixture(t);
  const verify = () => hostTriggerSeams.verifiedTool(f.candidate, f.tool, f.base);
  assert.ok(verify());
  write(f.tool, 'scripts/checked-gh.ts', '// changed after the trigger\n');
  assert.equal(verify(), false);
  assert.equal(hostTriggerSeams.verifiedTool(f.candidate, f.candidate, f.base), false);
});

test('an unknown version cannot select a route even without a review record', async (t) => {
  const doc = JSON.parse(config());
  delete doc.schemaVersion;
  const f = fixture(t, JSON.stringify(doc), { tool: REVIEW_TOOL });
  const record = join(f.root, 'calls.jsonl');
  const run = await starter(f.args(join(f.root, 'out'), ...reviewArgs), join(f.root, 'home'), '', {
    FIXTURE_CALLS: record,
    FIXTURE_EXITS: '{}',
  });
  assert.equal(run.status, 3, run.stderr);
  assert.equal(starterLines(run.stdout)[0]?.code, 'review_unconfigured');
  assert.deepEqual(calls(record), []);
});

test('the router stage is read exactly: a value that is no text is never converted', async (t) => {
  const withStage = (stage: unknown) => {
    const document = JSON.parse(config());
    document.delivery.stages[0].stage = stage;
    return `${JSON.stringify(document, null, 2)}\n`;
  };
  for (const stage of [['required'], ['observing'], { toString: null }, 1, null, true])
    assert.equal(
      refusal(() => checkRouterInUse(JSON.parse(withStage(stage)))),
      'router_not_in_use',
      JSON.stringify(stage),
    );
  // Twins: the exact texts.
  for (const stage of ['observing', 'required'])
    assert.equal(
      refusal(() => checkRouterInUse(JSON.parse(withStage(stage)))),
      'accepted',
    );
  // Through the starter, on both paths: refused with exit 3 before any call or output folder.
  for (const make of [
    () => fixture(t, withStage({ toString: null }), { tool: REVIEW_TOOL }),
    () => {
      const document = JSON.parse(configV5());
      document.delivery.stages[0].stage = ['required'];
      return reviewFixture(t, JSON.stringify(document));
    },
  ]) {
    const f = make();
    const record = join(f.root, 'calls.jsonl');
    const run = await starter(
      f.args(join(f.root, 'out'), ...reviewArgs),
      join(f.root, 'home'),
      '',
      { FIXTURE_CALLS: record, FIXTURE_EXITS: '{}' },
    );
    assert.equal(run.status, 3, run.stderr);
    assert.equal(starterLines(run.stdout)[0]?.code, 'router_not_in_use');
    assert.deepEqual(calls(record), []);
    assert.ok(!existsSync(join(f.root, 'out')));
  }
});

// These expected clients are an independent decision table for the list below.
// A dash means that a review must work with no subscription client. None of the
// expectations come from the starter, the router or the assignment code.
function threeProviders(order: string[] = ['first', 'blue', 'green', 'second']) {
  const base = JSON.parse(configV5({ profiles: order }));
  for (const id of ['blue', 'green', 'outside']) {
    base.models.push({
      id,
      provider: 'google',
      family: 'gemini',
      model: 'example-' + id,
      effort: 'high',
    });
  }
  base.router.assignments.push({ role: 'review-of-antigravity', profiles: ['first'] });
  return base;
}

test('client oracle: the first eligible or explicit profile determines the permitted client', (t) => {
  const f = reviewFixture(t, JSON.stringify(threeProviders()), {
    candidateConfig: JSON.stringify(threeProviders(['outside', 'second'])),
  });
  const executable = join(f.root, 'client');
  write(f.root, 'client', 'stand-in');
  const codexHome = codexHomeOf(f.root);
  mkdirSync(codexHome, { recursive: true });
  // The route is the billing rule for this repository's own reviews, written here by hand: only a
  // reviewer of Google runs over the subscription. `first` is of OpenAI, `blue` and `green` of
  // Google, `second` of Anthropic.
  const rows = [
    // author, selection, caller, allowed clients on Windows, route
    ['codex', null, 'openai', ['-'], 'subscription-only'],
    ['codex', 'green', 'openai', ['-'], 'subscription-only'],
    ['codex', 'second', 'openai', ['claude'], 'api-first'],
    ['claude', null, 'anthropic', ['-', 'codex'], 'api-first'],
    ['claude', 'blue', 'anthropic', ['-'], 'subscription-only'],
    ['antigravity', null, 'google', ['-', 'codex'], 'api-first'],
    ['antigravity', 'first', 'google', ['-', 'codex'], 'api-first'],
    ['antigravity', 'second', 'google', ['claude'], 'api-first'],
  ] as const;
  for (const [author, profile, caller, allowed, route] of rows) {
    for (const client of ['-', 'claude', 'codex']) {
      const args = f.args(join(f.root, 'out'), ...reviewArgs);
      args[1] = author;
      if (profile) args.push('--profile', profile);
      if (client !== '-') args.push('--' + client, executable);
      const input = parseOptions(args, 'win32', f.root);
      const where = JSON.stringify({ author, profile, client });
      if (!allowed.some((value) => value === client)) {
        assert.equal(
          refusal(() => prepare(input, STARTER, 'win32')),
          'invalid_option',
          where,
        );
        continue;
      }
      const { argv, checkArgv } = prepare(input, STARTER, 'win32');
      assert.equal(argv[argv.indexOf('--caller-provider') + 1], caller, where);
      assert.equal(argv.filter((arg) => arg === '--route').length, 1, where);
      assert.equal(argv[argv.indexOf('--route') + 1], route, where);
      const run = parseCliOptions(argv.slice(3), REVIEW_RUN_OPTIONS);
      const status = parseCliOptions(checkArgv!.slice(3), REVIEW_STATUS_OPTIONS);
      assert.equal(run.value('--route'), route, where);
      assert.equal(run.value('--profile') ?? null, profile, where);
      assert.equal(status.value('--profile') ?? null, profile, where);
      assert.equal(argv.includes('--claude'), client === 'claude', where);
      assert.equal(argv.includes('--codex'), client === 'codex', where);
      assert.ok(
        !checkArgv!.some((arg) =>
          ['--claude', '--codex', '--caller-provider', '--route'].includes(arg),
        ),
        where,
      );
      for (const cmd of [argv, checkArgv!]) {
        assert.equal(cmd.includes('--profile'), profile !== null, where);
        if (profile) assert.equal(cmd[cmd.indexOf('--profile') + 1], profile, where);
        assert.equal(cmd[cmd.indexOf('--authors') + 1], join(f.root, 'out', 'authors.json'), where);
      }
    }
  }
  for (const [author, profile] of [
    ['claude', 'second'],
    ['codex', 'first'],
    ['antigravity', 'blue'],
    ['codex', 'outside'],
    ['codex', 'absent'],
  ] as const) {
    const input = f.input({ ...reviewInput, author, profile });
    assert.equal(
      refusal(() => prepare(input, STARTER)),
      'profile_not_eligible',
      profile,
    );
  }
  assert.ok(!existsSync(join(f.root, 'out')));
});

test('client oracle: changing the base order changes the default without a fixed author pair', (t) => {
  const f = reviewFixture(t, JSON.stringify(threeProviders(['second', 'blue', 'first'])));
  const input = f.input({ ...reviewInput, author: 'antigravity' });
  assert.equal(
    refusal(() => prepare(input, STARTER)),
    'invalid_option',
  );
  const result = prepare({ ...input, claude: join(f.root, 'client') }, STARTER);
  assert.equal(result.role, 'review');
  assert.ok(!result.argv.includes('--profile'));
  assert.equal(result.authors?.entries[0]?.family, 'gemini');
  const old = reviewFixture(t);
  assert.equal(
    refusal(() => prepare(old.input({ ...reviewInput, author: 'antigravity' }), STARTER)),
    'author_family_unknown',
  );
});

test('client oracle: status and run hand the inert tool the same selection and author', async (t) => {
  const f = reviewFixture(t, JSON.stringify(threeProviders()));
  const record = join(f.root, 'calls.jsonl');
  for (const mode of ['status', 'run']) {
    const args = f.args(
      join(f.root, mode),
      ...reviewArgs,
      '--profile',
      'second',
      '--claude',
      join(f.root, 'client'),
    );
    args[1] = 'antigravity';
    if (mode === 'status') args.push('--check');
    const result = await starter(args, join(f.root, 'home'), '', { FIXTURE_CALLS: record });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  const seen = calls(record);
  assert.deepEqual(
    seen.map((entry) => entry.call),
    ['review status', 'review run'],
  );
  for (const { args, authors } of seen) {
    assert.equal(args[args.indexOf('--profile') + 1], 'second');
    assert.deepEqual(authors, {
      candidate: f.head,
      entries: [{ kind: 'author', family: 'gemini', model: 'example-model-c' }],
    });
  }
});

test('client oracle: the route list can change provider but cannot select a profile or mix providers', (t) => {
  const base = threeProviders();
  base.delivery.stages = base.delivery.stages.filter(
    (stage: { component: string }) => stage.component !== 'review',
  );
  base.router.assignments[1].profiles = ['blue', 'green'];
  const f = reviewFixture(t, JSON.stringify(base));
  const input = f.input({ author: 'codex' });
  const route = prepare(input, STARTER);
  assert.equal(route.role, 'review-of-codex');
  assert.ok(!route.argv.includes('--claude'));
  // Both reviewers of a Codex author are of Google here; the one of an Antigravity author is of OpenAI.
  const routes = (argv: readonly string[]) =>
    argv.flatMap((arg, at) => (arg === '--route' ? [argv[at + 1]] : []));
  assert.equal(route.argv[1], 'route');
  assert.deepEqual(routes(route.argv), ['subscription-only']);
  const other = prepare(f.input({ author: 'antigravity' }), STARTER);
  assert.equal(other.role, 'review-of-antigravity');
  assert.deepEqual(routes(other.argv), ['api-first']);
  assert.equal(
    refusal(() => prepare({ ...input, profile: 'blue' }, STARTER)),
    'invalid_option',
  );
  assert.equal(
    refusal(() => prepare({ ...input, claude: join(f.root, 'client') }, STARTER)),
    'invalid_option',
  );
  base.router.assignments[1].profiles = ['blue', 'second'];
  assert.equal(
    refusal(() => chooseRole(base, 'codex', 'route')),
    'reviewer_not_allowed',
  );
});

test('a Google review gets an empty temporary folder of its own, removed with what the review left', async (t) => {
  const f = reviewFixture(t, JSON.stringify(threeProviders()));
  const record = join(f.root, 'calls.jsonl');
  const shared = sharedTemporary(f.root);
  // Where names differ by their letters, other spellings name a second folder.
  const second = join(f.root, 'second');
  mkdirSync(second);
  const spellings =
    process.platform === 'win32' ? {} : { Temp: second, tmp: second, TmpDir: second };
  // Codex wrote, so the first eligible reviewer is `blue`, of Google. The invented review leaves a
  // file and a folder behind and approves.
  const args = f.args(join(f.root, 'out'), ...reviewArgs);
  args[1] = 'codex';
  const run = await starter(args, join(f.root, 'home'), '', {
    FIXTURE_CALLS: record,
    FIXTURE_LEAVE: 'files',
    ...shared.environment,
    ...spellings,
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const [only, ...rest] = calls(record);
  assert.deepEqual(rest, []);
  assert.equal(only!.call, 'review run');
  assert.deepEqual(
    only!.args.flatMap((arg, at) => (arg === '--route' ? [only!.args[at + 1]] : [])),
    ['subscription-only'],
  );
  const [folder] = temporaryOf(only!);
  assert.deepEqual(temporaryOf(only!), [folder, folder, folder]);
  assert.equal(realpathSync.native(dirname(folder!)), realpathSync.native(shared.own));
  assert.notEqual(folder, shared.own);
  assert.ok(!['kept', 'kept.txt'].includes(basename(folder!)));
  assert.deepEqual(only!.held, []);
  // The invented review wrote its file and its folder there before it ended.
  assert.equal(readFileSync(record + '.left', 'utf8'), folder);
  // No other spelling of the three names reaches the review.
  assert.deepEqual(only!.named.map(([name]) => name).sort(), ['TEMP', 'TMP', 'TMPDIR']);
  assert.ok(!existsSync(folder!));
  const written = json(join(f.root, 'out', 'starter.json'));
  assert.equal(written.temporaryFolder, 'removed');
  assert.equal(written.exit, 0);
  assert.equal(written.failure, null);
  shared.untouched();
});

test('the check of a Google review starts in the folder the starter had and records none', async (t) => {
  const f = reviewFixture(t, JSON.stringify(threeProviders()));
  const record = join(f.root, 'calls.jsonl');
  const shared = sharedTemporary(f.root);
  const args = f.args(join(f.root, 'out'), ...reviewArgs, '--check');
  args[1] = 'codex';
  const run = await starter(args, join(f.root, 'home'), '', {
    FIXTURE_CALLS: record,
    ...shared.environment,
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const [only, ...rest] = calls(record);
  assert.deepEqual(rest, []);
  assert.equal(only!.call, 'review status');
  assert.ok(!only!.args.includes('--route'));
  assert.deepEqual(temporaryOf(only!), [shared.own, shared.own, shared.own]);
  assert.ok(!('temporaryFolder' in json(join(f.root, 'out', 'starter.json'))));
  shared.untouched();
});

test(
  'a folder that cannot be removed is named with the exit of the review, and the next review gets a new one',
  { skip: process.getuid?.() === 0 ? 'this user can remove everything' : false },
  async (t) => {
    const f = reviewFixture(t, JSON.stringify(threeProviders()));
    const record = join(f.root, 'calls.jsonl');
    const holder = join(f.root, 'holder');
    const shared = sharedTemporary(f.root);
    const start = (out: string, extra: NodeJS.ProcessEnv) => {
      const args = f.args(join(f.root, out), ...reviewArgs);
      args[1] = 'codex';
      return starter(args, join(f.root, 'home'), '', {
        FIXTURE_CALLS: record,
        ...shared.environment,
        ...extra,
      });
    };
    let first: string | undefined;
    try {
      // Exit 2 is neither an approval nor what Node gives a program that fails by itself.
      const blocked = await start('blocked', {
        FIXTURE_LEAVE: 'blocked',
        FIXTURE_HOLDER: holder,
        FIXTURE_EXITS: '{"review run":2}',
      });
      const [call] = calls(record);
      assert.equal(call!.call, 'review run');
      [first] = temporaryOf(call!);
      assert.equal(dirname(first!), shared.own);
      // First of all the block held: the folder is still there.
      assert.ok(existsSync(first!));
      assert.equal(blocked.status, 2, blocked.stdout + blocked.stderr);
      const written = json(join(f.root, 'blocked', 'starter.json'));
      assert.equal(written.exit, 2);
      assert.equal(typeof written.temporaryFolder.left, 'string');
      assert.equal(realpathSync.native(written.temporaryFolder.left), realpathSync.native(first!));

      const next = await start('next', {});
      assert.equal(next.status, 0, next.stdout + next.stderr);
      const [, second, ...rest] = calls(record);
      assert.deepEqual(rest, []);
      assert.equal(second!.call, 'review run');
      const [folder] = temporaryOf(second!);
      assert.deepEqual(temporaryOf(second!), [folder, folder, folder]);
      assert.equal(dirname(folder!), shared.own);
      assert.notEqual(folder, first);
      assert.deepEqual(second!.held, []);
      assert.ok(!existsSync(folder!));
      assert.equal(json(join(f.root, 'next', 'starter.json')).temporaryFolder, 'removed');
      assert.ok(existsSync(first!));
    } finally {
      // Take the block away, so that the fixture can be removed.
      // Also when the run failed before the folder was known.
      if (existsSync(holder)) process.kill(Number(readFileSync(holder, 'utf8')));
      for (const entry of readdirSync(shared.own)) {
        const nested = join(shared.own, entry, 'nested');
        if (process.platform !== 'win32' && existsSync(nested)) chmodSync(nested, 0o700);
      }
    }
  },
);

test('a Google review that cannot have a folder of its own does not start', async (t) => {
  const f = reviewFixture(t, JSON.stringify(threeProviders()));
  const record = join(f.root, 'calls.jsonl');
  const missing = join(f.root, 'no-such-folder');
  const args = f.args(join(f.root, 'out'), ...reviewArgs);
  args[1] = 'codex';
  const run = await starter(args, join(f.root, 'home'), '', {
    FIXTURE_CALLS: record,
    TEMP: missing,
    TMP: missing,
    TMPDIR: missing,
  });
  assert.equal(run.status, 4, run.stdout + run.stderr);
  assert.ok(!existsSync(record));
  const written = json(join(f.root, 'out', 'starter.json'));
  assert.equal(written.temporaryFolder, 'not_created');
  assert.equal(written.exit, 4);
  assert.ok(
    starterLines(run.stdout).some((entry) => entry.starter === 'temporary_folder_not_created'),
  );
});

test('a temporary folder of its own replaces every spelling of the three names', () => {
  const environment = { Temp: 'a', tmp: 'b', TMPDIR: 'c', TEMPLATE: 'kept', PATH: 'kept too' };
  assert.deepEqual(reviewEnvironment(environment, 'own'), {
    TEMPLATE: 'kept',
    PATH: 'kept too',
    TEMP: 'own',
    TMP: 'own',
    TMPDIR: 'own',
  });
  assert.equal(reviewerRoute('google'), 'subscription-only');
  assert.equal(reviewerRoute('openai'), 'api-first');
  assert.equal(reviewerRoute('anthropic'), 'api-first');
});

test('a folder that cannot be removed is named and stops nothing', (t) => {
  const root = mkdtempSync(join(temporary(), 'pinned-review-folder-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'own');
  mkdirSync(folder);
  write(folder, 'left-by-the-client.txt', 'x');
  assert.equal(removedFolder(folder), 'removed');
  assert.ok(!existsSync(folder));
  // A name that no file system takes stands for a folder that a program still holds.
  const held = join(root, 'held\0');
  assert.deepEqual(removedFolder(held), { left: held });
});

// Main moves after the base of a fixture, and the candidate's repository learns of it.
function moveMain(f: Fixture, configuration: unknown = null): string {
  if (configuration === null) write(f.source, 'later.txt', 'another change on main\n');
  else write(f.source, CONFIG_PATH, JSON.stringify(configuration));
  git(f.source, 'add', '.');
  git(f.source, 'commit', '-q', '-m', 'main moves');
  git(f.source, 'push', '-q', 'origin', 'main');
  // The name `origin` of a review fixture is an address nothing may fetch from: take main from the folder.
  git(f.candidate, 'fetch', '-q', f.remote, '+refs/heads/main:refs/remotes/origin/main');
  return git(f.source, 'rev-parse', 'HEAD');
}

test('review path: an older base is refused before a slot or a client, for a review and for a check', async (t) => {
  // Slots are in use here and the tool carries the slot code, so a review that got through would
  // leave slot state below the home.
  const base = threeProviders();
  base.execution = {
    slots: { load: 1, acquisitionDeadlineMs: 60000, stateDir: 'fixture-reviews' },
  };
  base.delivery.stages.push({
    component: 'slots',
    stage: 'observing',
    date: '2026-01-01',
    evidence: 'invented',
    decision: 'invented',
  });
  const tool = {
    ...SLOT_TOOL,
    'packages/cli/src/main.ts': RECORDING,
  };
  const f = fixture(t, JSON.stringify(base), { tool, pin: 'pin-8', origin: GITHUB_ORIGIN });
  assert.equal(prepare(f.input(reviewInput), STARTER).slots, 'observing');
  const record = join(f.root, 'calls.jsonl');
  const home = join(f.root, 'home');
  // The twin: with the current base a check takes a slot, and its state lies below this home.
  const twinHome = join(f.root, 'twin-home');
  const twin = await starter(f.args(join(f.root, 'twin'), ...reviewArgs, '--check'), twinHome, '', {
    FIXTURE_CALLS: join(f.root, 'twin-calls.jsonl'),
  });
  assert.equal(twin.status, 0, twin.stdout + twin.stderr);
  assert.ok(existsSync(placesOf(twinHome).state));
  const tip = moveMain(f);
  assert.notEqual(tip, f.base);
  for (const mode of ['review', 'check']) {
    const args = f.args(join(f.root, mode), ...reviewArgs);
    if (mode === 'check') args.push('--check');
    const run = await starter(args, home, '', { FIXTURE_CALLS: record });
    assert.equal(run.status, 3, mode + run.stdout + run.stderr);
    assert.deepEqual(
      starterLines(run.stdout).map(({ starter: line, code }) => [line, code]),
      [['refused', 'base_not_current']],
      mode,
    );
    assert.ok(!existsSync(record), mode);
    assert.ok(!existsSync(placesOf(home).state), mode);
    assert.ok(!existsSync(join(f.root, mode)), mode);
  }
});

test('review path: the base must be the tip of main, whatever the tip changed', (t) => {
  // `configuration` is the file of the new commit of main, or `null` for a commit that changes
  // another file. The candidate takes the new commit in.
  const advanced = (configuration: unknown) => {
    const f = reviewFixture(t, JSON.stringify(threeProviders()));
    const tip = moveMain(f, configuration);
    git(f.candidate, 'merge', '-q', '--no-edit', '-X', 'ours', 'origin/main');
    return { f, head: git(f.candidate, 'rev-parse', 'HEAD'), tip };
  };
  const routeOf = (argv: readonly string[]) => argv[argv.indexOf('--route') + 1];

  // The tip lists a reviewer of Google first. The review command would select it, and from the
  // older base the starter would have decided for the API.
  const moved = advanced(threeProviders(['blue', 'first', 'green', 'second']));
  const old = moved.f.input({ ...reviewInput, candidate: moved.head });
  for (const check of [true, false])
    assert.equal(
      refusal(() => prepare({ ...old, check }, STARTER)),
      'base_not_current',
    );
  // The same candidate with the current base: Google, over the subscription, in a folder of its own.
  const current = prepare({ ...old, base: moved.tip }, STARTER);
  assert.equal(routeOf(current.argv), 'subscription-only');
  assert.equal(current.ownTemporaryFolder, true);

  // The starter does not judge what the tip changed. Another file, a further profile and another
  // family mode are refused alike with the older base.
  const profile = { id: 'unused', provider: 'openai', family: 'another-family', effort: 'high' };
  const grown = threeProviders();
  grown.models.push({ ...profile, model: 'example-unused' });
  const mode = threeProviders();
  mode.review.familyMode = 'single-family';
  for (const configuration of [null, grown, mode]) {
    const same = advanced(configuration);
    assert.equal(
      refusal(() => prepare(same.f.input({ ...reviewInput, candidate: same.head }), STARTER)),
      'base_not_current',
    );
  }
  // And a tip that changed another file is taken as the base, with the answer of before.
  const plain = advanced(null);
  const taken = prepare(
    plain.f.input({ ...reviewInput, candidate: plain.head, base: plain.tip }),
    STARTER,
  );
  assert.equal(routeOf(taken.argv), 'api-first');
  assert.equal(taken.ownTemporaryFolder, false);
});

test('route path: a review with an older base runs as before, because the tool reads the base it is given', async (t) => {
  const base = threeProviders();
  base.delivery.stages = base.delivery.stages.filter(
    (stage: { component: string }) => stage.component !== 'review',
  );
  const f = reviewFixture(t, JSON.stringify(base));
  const tip = moveMain(f);
  assert.notEqual(tip, f.base);
  assert.equal(git(f.candidate, 'rev-parse', 'refs/remotes/origin/main'), tip);
  const record = join(f.root, 'calls.jsonl');
  const run = await starter(f.args(join(f.root, 'out')), join(f.root, 'home'), '', {
    FIXTURE_CALLS: record,
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const [only, ...rest] = calls(record);
  assert.deepEqual(rest, []);
  assert.equal(only!.call, 'route');
  assert.equal(only!.args[only!.args.indexOf('--base') + 1], f.base);
});
