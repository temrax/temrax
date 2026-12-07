// The pinned review starter against real Git repositories in a temporary folder: a bare repository
// stands in for `origin`, so no test reaches the network. Commits, tags and configuration are
// invented for the fixture.
import '../../packages/supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPrivateFolder, placesOf } from '../../packages/cli/src/places.ts';
import { executionDefaults } from '../../packages/core/src/execution.ts';
import { openSlots } from '../../packages/slots/src/index.ts';
import { openSlotsWith } from '../../packages/slots/src/slots.ts';
import {
  codexHomeOf,
  CONFIG_PATH,
  KEEPER_RUNTIME_PATH,
  parseOptions,
  PIN_PATH,
  prepare,
  SLOT_LABEL,
  slotStage,
  STARTER_PATH,
  StarterRefusal,
} from '../pinned-review.ts';
import type { StarterInput } from '../pinned-review.ts';
import { helperOptions } from '../../packages/supervisor/test/support/host-guard.ts';
import { realGitBehind } from '../../packages/supervisor/test/support/real-git.ts';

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
          family: 'f',
          model: 'example-model-a',
          effort: 'high',
        },
        {
          id: 'second',
          provider: 'anthropic',
          family: 'g',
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
// configuration) and the annotated tag pin-1 at A. The candidate C changes pin and configuration;
// the tool clone stands at A, with the given files.
function fixture(
  t: TestContext,
  baseConfig = config(),
  options: { tool?: Record<string, string>; candidateConfig?: string } = {},
): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'pinned-review-'));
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
  write(
    source,
    PIN_PATH,
    `${JSON.stringify({ schemaVersion: 1, tag: 'pin-1', commit: pinned })}\n`,
  );
  write(source, CONFIG_PATH, baseConfig);
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'base');
  const base = git(source, 'rev-parse', 'HEAD');
  git(source, 'tag', '-a', 'pin-1', '-m', 'first pin', pinned);
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '-q', 'origin', 'main', 'refs/tags/pin-1');

  const candidate = join(root, 'candidate');
  git(root, 'clone', '-q', remote, candidate);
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
      git: GIT,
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
function starter(args: readonly string[], home: string, gate = ''): Promise<Started> {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^GIT_/iu.test(name)) env[name] = value;
  Object.assign(env, { HOME: home, USERPROFILE: home, FIXTURE_ROUTE_GATE: gate });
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

test(
  'the starter reads pin and configuration at the base and builds its own argument list',
  helperOptions(),
  (t) => {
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
    assert.ok(!codex.includes('--codex'));
  },
);

test(
  'the Codex CLI joins only as the subscription fallback of a Claude author, in its own home',
  helperOptions(),
  (t) => {
    const f = fixture(t);
    const executable = join(f.root, 'codex.exe');
    write(f.root, 'codex.exe', 'invented client\n');
    const home = codexHomeOf(join(f.root, 'user'));
    mkdirSync(home, { recursive: true });
    const argv = prepare(f.input({ codex: { executable, home } }), STARTER).argv;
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
        prepare(f.input({ codex: { executable: join(f.root, 'none.exe'), home } }), STARTER),
      ),
      'codex_missing',
    );
    assert.equal(
      refusal(() =>
        prepare(f.input({ codex: { executable, home: join(f.root, 'no-home') } }), STARTER),
      ),
      'codex_home_missing',
    );
    const inCheckout = join(f.candidate, '.temrax', 'codex-native');
    mkdirSync(inCheckout, { recursive: true });
    assert.equal(
      refusal(() => prepare(f.input({ codex: { executable, home: inCheckout } }), STARTER)),
      'codex_home_inside_checkout',
    );
    assert.equal(
      refusal(() => prepare(f.input({ codex: { executable, home: f.tool } }), STARTER)),
      'codex_home_inside_checkout',
    );
    assert.ok(!existsSync(join(f.root, 'out')));
  },
);

test(
  'a Windows tool clone without the keeper runtime is refused, naming the install step',
  helperOptions(),
  (t) => {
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
  },
);

test('a starter or base taken from the pull request is refused', helperOptions(), (t) => {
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

test(
  'a moved, deleted or missing pin tag is refused, locally and at origin',
  helperOptions(),
  (t) => {
    const f = fixture(t);
    assert.equal(
      refusal(() => prepare(f.input(), STARTER)),
      'accepted',
    );

    // Moved at origin only: the clone still names the pinned commit.
    git(f.source, 'tag', '-f', '-a', 'pin-1', '-m', 'moved', f.base);
    git(f.source, 'push', '-q', '--force', 'origin', 'refs/tags/pin-1');
    assert.equal(
      refusal(() => prepare(f.input(), STARTER)),
      'tag_moved_remote',
    );

    // Deleted at origin.
    git(f.source, 'push', '-q', 'origin', ':refs/tags/pin-1');
    assert.equal(
      refusal(() => prepare(f.input(), STARTER)),
      'tag_missing_remote',
    );

    // Moved in the clone.
    git(f.tool, 'tag', '-f', '-a', 'pin-1', '-m', 'moved here', f.base);
    assert.equal(
      refusal(() => prepare(f.input(), STARTER)),
      'tag_moved_local',
    );

    // Missing in the clone.
    git(f.tool, 'tag', '-d', 'pin-1');
    assert.equal(
      refusal(() => prepare(f.input(), STARTER)),
      'tag_missing_local',
    );
  },
);

test(
  'the tool clone must be clean, at the pinned commit and outside the repository',
  helperOptions(),
  (t) => {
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
  },
);

test(
  'the base configuration must use the router and name a reviewer of the other provider',
  helperOptions(),
  (t) => {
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
  },
);

test('options are an allow-list with absolute paths and full commit ids', helperOptions(), () => {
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
  const refused = (args: string[], platform: NodeJS.Platform = process.platform) =>
    refusal(() => parseOptions(args, platform));

  // The Codex fallback: a Claude author on Windows, with the home fixed below the user's home.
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
  assert.equal(refused([...good, '--claude', join(root, 'c')]), 'invalid_option');
  assert.equal(
    refused(good.map((value) => (value === 'claude' ? 'codex' : value))),
    'invalid_option',
  );
  assert.equal(refused(good.map((value) => (value === id ? 'abc123' : value))), 'invalid_option');
  assert.equal(
    refused(good.map((value) => (value === join(root, 'r') ? 'relative/path' : value))),
    'invalid_option',
  );
  assert.ok(!existsSync(join(root, 'o')));
});

test(
  'slots: the stage at the base decides; only observing takes a slot and required refuses',
  helperOptions(),
  (t) => {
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
  },
);

test(
  'slots: a second starter waits in arrival order for the slot of the review, then runs',
  helperOptions(),
  async (t) => {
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
  },
);

test(
  'slots: an unreadable slot state never blocks the review; the record says why',
  helperOptions(),
  async (t) => {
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
  },
);

test(
  'slots: a hold no path can end never blocks the review; the record names it',
  helperOptions(),
  async (t) => {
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
  },
);

test(
  'slots: past the acquisition deadline the review runs without a slot, recorded',
  helperOptions(),
  async (t) => {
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
  },
);

test(
  'slots: a pinned clone without slot code, or slots not in use, leave the review as it was',
  helperOptions(),
  async (t) => {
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
  },
);
