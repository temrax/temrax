// The writer of contract heads against real Git repositories in a temporary folder: a records
// repository whose `origin/main` holds the configuration, and head files beside it. Each refusal has
// a twin that differs in the one input and stores. Packages, accounts and paths are invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { realGitBehind } from '../../packages/supervisor/test/support/real-git.ts';
import { recordDigest } from '../../packages/verify/src/canonical.ts';
import {
  BASE_REF,
  HeadRefusal,
  parseOptions,
  writeHead,
  type RefusalCode,
} from '../contract-head.ts';

const GIT =
  process.platform === 'win32'
    ? realGitBehind('C:\\Program Files\\Git\\cmd\\git.exe')
    : '/usr/bin/git';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPT = join(ROOT, 'scripts', 'contract-head.ts');
const STORE = 'refs/temrax/contracts';
const OWNER = 'fixture-owner';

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

/**
 * This repository's file as version 5, with an invented approver. Remove sections and fields
 * added in later versions.
 */
function versionFive(): string {
  const own = JSON.parse(readFileSync(join(ROOT, 'temrax.config.json'), 'utf8'));
  assert.ok(own.schemaVersion >= 5);
  const { providerData: _release, ...security } = own.security ?? {};
  const { measurementLine: _line, ...observation } = own.observation;
  const { security: _security, work: _work, qa: _qa, agents: _agents, ...rest } = own;
  const { budgetPolicy: _policy, ...router } = own.router;
  const five = {
    ...rest,
    router,
    observation,
    ...(Object.keys(security).length === 0 ? {} : { security }),
    schemaVersion: 5,
    // Only version 10 allows more than ten rounds.
    review: { ...own.review, rounds: Math.min(own.review.rounds, 10) },
    mergeGovernance: { ...own.mergeGovernance, approvers: [OWNER] },
  };
  return `${JSON.stringify(five, null, 2)}\n`;
}
const versionFour = () =>
  readFileSync(join(ROOT, 'packages/schema/test/fixtures/config-v4/evidence.json'), 'utf8');

interface World {
  readonly root: string;
  readonly records: string;
  /** A new commit on `origin/main` (the remote-tracking ref only) holding this configuration. */
  base(config: string | null): void;
  file(name: string, content: string): string;
  tip(): string | null;
}

function world(t: TestContext, config: string | null = versionFive()): World {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contract-head-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const records = join(root, 'records');
  mkdirSync(records);
  git(records, 'init', '--quiet');
  const self: World = {
    root,
    records,
    base(text) {
      if (text === null)
        git(records, 'rm', '--quiet', '--cached', '--ignore-unmatch', 'temrax.config.json');
      else {
        writeFileSync(join(records, 'temrax.config.json'), text);
        git(records, 'add', 'temrax.config.json');
      }
      git(records, 'commit', '--quiet', '--allow-empty', '-m', 'base');
      git(records, 'update-ref', BASE_REF, 'HEAD');
    },
    file(name, content) {
      const path = join(root, name);
      writeFileSync(path, content);
      return path;
    },
    tip() {
      const result = spawnSync(GIT, ['-C', records, 'rev-parse', '--verify', '--quiet', STORE], {
        env: environment(),
        encoding: 'utf8',
      });
      return result.status === 0 ? result.stdout.trim() : null;
    },
  };
  self.base(config);
  return self;
}

type Head = Record<string, unknown>;
function head(fields: Head = {}): Head {
  return {
    schemaVersion: 2,
    kind: 'contract-head',
    package: 'M9.1',
    scope: ['packages/toy/'],
    risks: ['toy-risk'],
    criteria: [{ id: 'toy-criterion', tests: ['packages/toy/test/alpha.test.ts'] }],
    protective: false,
    surfaces: [],
    revision: 1,
    previous: null,
    authorizer: { role: 'architect', profile: 'openai-review' },
    ...fields,
  };
}
const digestOf = (value: Head) => recordDigest(value as never);

async function write(w: World, value: Head | string, name = 'head.json') {
  const text = typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`;
  return writeHead({ repository: w.records, head: w.file(name, text), git: GIT });
}

async function refused(w: World, value: Head | string, code: RefusalCode): Promise<void> {
  const before = w.tip();
  await assert.rejects(write(w, value), (error) => {
    assert.ok(error instanceof HeadRefusal, String(error));
    assert.equal(error.code, code);
    return true;
  });
  assert.equal(w.tip(), before, 'a refusal writes nothing');
}

test('a first revision by the architect is stored under the configured ref, and stored again only as the same contract', async (t) => {
  const w = world(t);
  assert.equal(w.tip(), null);
  const first = await write(w, head());
  assert.deepEqual(first, {
    package: 'M9.1',
    revision: 1,
    digest: digestOf(head()),
    repeated: false,
  });
  const tip = w.tip();
  assert.notEqual(tip, null);
  const again = await write(w, head());
  assert.equal(again.repeated, true);
  assert.equal(again.digest, first.digest);
  // A profile of `null` authorizes as the architect too.
  const other = await write(
    w,
    head({ package: 'M9.2', authorizer: { role: 'architect', profile: null } }),
  );
  assert.equal(other.revision, 1);
});

test('usage: every option is named once with an absolute path; the twin parses', () => {
  const absolute = join(tmpdir(), 'x.json');
  for (const argv of [
    [],
    ['--repository', absolute],
    ['--repository', 'records', '--head', absolute],
    ['--repository', absolute, '--head', absolute, '--head', absolute],
    ['--repository', absolute, '--head', absolute, '--config', absolute],
    ['--repository', absolute, '--head'],
    ['--repository', absolute, '--head', absolute, '--git', 'git'],
  ])
    assert.throws(
      () => parseOptions(argv),
      (error) => error instanceof HeadRefusal && error.code === 'usage',
    );
  assert.deepEqual(parseOptions(['--repository', absolute, '--head', absolute]), {
    repository: absolute,
    head: absolute,
    git: process.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git',
  });
});

test('the default Git is the absolute path verify runs, so a run without --git stores', async (t) => {
  const w = world(t);
  const options = parseOptions([
    '--repository',
    w.records,
    '--head',
    w.file('head.json', JSON.stringify(head())),
  ]);
  assert.ok(isAbsolute(options.git));
  assert.equal((await writeHead(options)).revision, 1);
});

test('a byte-order mark is kept for the readers: a head or a base configuration with one refuses; the twins have none', async (t) => {
  const w = world(t);
  const mark = String.fromCharCode(0xfeff);
  await refused(w, mark + JSON.stringify(head()), 'invalid_contract');
  w.base(mark + versionFive());
  await refused(w, head(), 'config_unreadable');
  w.base(versionFive());
  assert.equal((await write(w, JSON.stringify(head()))).revision, 1);
});

test('base_unknown: no origin/main in the records repository; the twin has one', async (t) => {
  const w = world(t);
  git(w.records, 'update-ref', '-d', BASE_REF);
  await refused(w, head(), 'base_unknown');
  git(w.records, 'update-ref', BASE_REF, 'HEAD');
  assert.equal((await write(w, head())).revision, 1);
});

test('config_unreadable: the configuration at the base is missing or no configuration; the twin reads', async (t) => {
  const w = world(t);
  w.base(null);
  await refused(w, head(), 'config_unreadable');
  w.base('{"schemaVersion": 5, "schemaVersion": 5}\n');
  await refused(w, head(), 'config_unreadable');
  w.base(versionFive());
  assert.equal((await write(w, head())).revision, 1);
});

test('contract_store_unconfigured: a base before version 5, whatever the working tree holds; the twin is version 5', async (t) => {
  const w = world(t, versionFour());
  // The working tree and the branch hold version 5; only the base counts.
  writeFileSync(join(w.records, 'temrax.config.json'), versionFive());
  git(w.records, 'add', 'temrax.config.json');
  git(w.records, 'commit', '--quiet', '-m', 'candidate');
  await refused(w, head(), 'contract_store_unconfigured');
  git(w.records, 'update-ref', BASE_REF, 'HEAD');
  assert.equal((await write(w, head())).revision, 1);
});

test('a version-6 base names the contract store as version 5 does: it stores a head; the twin before version 5 refuses', async (t) => {
  const v6 = JSON.parse(versionFive());
  const w = world(t, `${JSON.stringify({ ...v6, schemaVersion: 6 }, null, 2)}\n`);
  assert.equal((await write(w, head())).revision, 1);
  const before = world(t, versionFour());
  await refused(before, head(), 'contract_store_unconfigured');
});

test('head_unreadable: a missing file or a folder; the twin is a file', async (t) => {
  const w = world(t);
  const before = w.tip();
  for (const path of [join(w.root, 'missing.json'), w.root])
    await assert.rejects(
      writeHead({ repository: w.records, head: path, git: GIT }),
      (error) => error instanceof HeadRefusal && error.code === 'head_unreadable',
    );
  assert.equal(w.tip(), before);
  assert.equal((await write(w, head())).revision, 1);
});

test('invalid_contract: a version-1 head, a doubled key, a field outside the schema; the twin is a version-2 head', async (t) => {
  const w = world(t);
  const { surfaces, revision, previous, authorizer, ...one } = head();
  void [surfaces, revision, previous, authorizer];
  await refused(w, { ...one, schemaVersion: 1 }, 'invalid_contract');
  await refused(w, `{"schemaVersion": 2, ${JSON.stringify(head()).slice(1)}`, 'invalid_contract');
  await refused(w, head({ owner: OWNER }), 'invalid_contract');
  await refused(
    w,
    head({ authorizer: { role: 'model', profile: 'openai-review' } }),
    'invalid_contract',
  );
  assert.equal((await write(w, head())).revision, 1);
});

test('profile_unknown: the architect names no profile of the base; the twin names one', async (t) => {
  const w = world(t);
  await refused(
    w,
    head({ authorizer: { role: 'architect', profile: 'nobody-review' } }),
    'profile_unknown',
  );
  const stored = await write(
    w,
    head({ authorizer: { role: 'architect', profile: 'anthropic-review' } }),
  );
  assert.equal(stored.revision, 1);
});

test('approver_unlisted: an approver the base does not list; the twin is listed, compared ignoring case', async (t) => {
  const w = world(t);
  await refused(
    w,
    head({ authorizer: { role: 'approver', account: 'someone-else' } }),
    'approver_unlisted',
  );
  const stored = await write(
    w,
    head({ authorizer: { role: 'approver', account: 'Fixture-Owner' } }),
  );
  assert.equal(stored.revision, 1);
});

test('narrowing_unapproved: the architect drops a risk tag; the twin is the approver, and an addendum needs no approver', async (t) => {
  const w = world(t);
  const first = await write(w, head());
  const narrowed = head({ risks: [], revision: 2, previous: first.digest });
  await refused(w, narrowed, 'narrowing_unapproved');
  const approved = await write(w, {
    ...narrowed,
    authorizer: { role: 'approver', account: OWNER },
  });
  assert.equal(approved.revision, 2);
  const addendum = head({ risks: ['other-risk'], revision: 3, previous: approved.digest });
  assert.equal((await write(w, addendum)).revision, 3);
});

test('chain_broken: a wrong predecessor, a skipped or repeated revision; the twin names the last revision', async (t) => {
  const w = world(t);
  const first = await write(w, head());
  await refused(
    w,
    head({ revision: 2, previous: 'f'.repeat(64), scope: ['docs/toy.md', 'packages/toy/'] }),
    'chain_broken',
  );
  await refused(w, head({ revision: 3, previous: first.digest }), 'chain_broken');
  await refused(w, head({ protective: true }), 'chain_broken');
  const next = await write(w, head({ revision: 2, previous: first.digest, protective: true }));
  assert.equal(next.revision, 2);
  // The first revision is superseded now: writing it again would be a second head of revision 1.
  await refused(w, head(), 'chain_broken');
});

test('contract_store_broken: the ref names a commit outside the store form; the twin starts an empty store', async (t) => {
  const w = world(t);
  git(w.records, 'update-ref', STORE, 'HEAD');
  await refused(w, head(), 'contract_store_broken');
  git(w.records, 'update-ref', '-d', STORE);
  assert.equal((await write(w, head())).revision, 1);
});

test('the command line: one JSON line, exit 0 when stored and 3 when refused', async (t) => {
  const w = world(t);
  const run = (path: string) =>
    spawnSync(process.execPath, [SCRIPT, '--repository', w.records, '--head', path, '--git', GIT], {
      encoding: 'utf8',
      env: environment(),
    });
  const good = run(w.file('good.json', JSON.stringify(head())));
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(JSON.parse(good.stdout), {
    outcome: 'stored',
    package: 'M9.1',
    revision: 1,
    digest: digestOf(head()),
    repeated: false,
  });
  const bad = run(
    w.file('bad.json', JSON.stringify(head({ revision: 3, previous: 'f'.repeat(64) }))),
  );
  assert.equal(bad.status, 3, bad.stderr);
  const answer = JSON.parse(bad.stdout) as { outcome: string; code: string };
  assert.equal(answer.outcome, 'refused');
  assert.equal(answer.code, 'chain_broken');
});
