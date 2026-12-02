// The pinned review starter against real Git repositories in a temporary folder: a bare repository
// stands in for `origin`, so no test reaches the network. Commits, tags and configuration are
// invented for the fixture.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  codexHomeOf,
  CONFIG_PATH,
  parseOptions,
  PIN_PATH,
  prepare,
  STARTER_PATH,
  StarterRefusal,
} from '../pinned-review.ts';
import type { StarterInput } from '../pinned-review.ts';

const STARTER = readFileSync(fileURLToPath(new URL('../pinned-review.ts', import.meta.url)));
const GIT = process.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';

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
}

// origin holds main with the pinned commit A and the base B (starter, pin record naming A,
// configuration) and the annotated tag pin-1 at A. The candidate C changes pin and configuration;
// the tool clone stands at A.
function fixture(t: TestContext, baseConfig = config()): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'pinned-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  mkdirSync(source);
  git(root, 'init', '-q', '--bare', remote);
  git(source, 'init', '-q');
  write(source, 'notes.txt', 'pinned state\n');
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
  write(candidate, CONFIG_PATH, config({ claudeReviewer: 'anthropic' }));
  git(candidate, 'commit', '-q', '-am', 'candidate');
  const head = git(candidate, 'rev-parse', 'HEAD');

  const tool = join(root, 'tool');
  git(root, 'clone', '-q', remote, tool);
  git(tool, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', pinned);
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
  };
}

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
  for (const never of ['--codex', '--config-dir', '--launcher', '--claude', '--codex-home'])
    assert.ok(!argv.includes(never), never);

  // A Codex author gets the Anthropic reviewer through the given Claude CLI.
  const claudeCli = join(f.root, 'claude.exe');
  const codex = prepare(f.input({ author: 'codex', claude: claudeCli }), STARTER).argv;
  assert.equal(codex[codex.indexOf('--role') + 1], 'review-of-codex');
  assert.equal(codex[codex.indexOf('--caller-provider') + 1], 'openai');
  assert.equal(codex[codex.indexOf('--claude') + 1], claudeCli);
  assert.ok(!codex.includes('--codex'));
});

test('the Codex CLI joins only as the subscription fallback of a Claude author, in its own home', (t) => {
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

test('a moved, deleted or missing pin tag is refused, locally and at origin', (t) => {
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
