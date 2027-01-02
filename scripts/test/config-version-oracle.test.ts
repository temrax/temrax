// Counter-test of the configuration-version gate of the two enforcing tools: a hand-written table,
// written from the rule "version 5 or later" (`docs/design/review-starter.md`, "One decision, from
// the base only"; `docs/delivery/contract-heads.md`), not from the tools' code. Each row is the
// `schemaVersion` text of the base's configuration and what the tool answers for it.
//
// - The review starter (`choosePath`) with the review path in use and a pin after pin-7: a whole
//   number from 5 through 10 takes the review path; anything else is
//   `review_unconfigured`.
// - The contract-head tool against a toy records repository: versions 5 through 12 store the head; an
//   older version names no contract store (`contract_store_unconfigured`); a version the reader does
//   not know is unreadable (`config_unreadable`).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { HeadRefusal, writeHead } from '../contract-head.ts';
import { realGitBehind } from '../../packages/supervisor/test/support/real-git.ts';
import { choosePath, StarterRefusal } from '../pinned-review.ts';

/** `schemaVersion` as it stands in the JSON text, and the starter's answer. */
const STARTER_ROWS: readonly (readonly [string | null, 'review' | 'review_unconfigured'])[] = [
  ['5', 'review'],
  ['6', 'review'],
  ['7', 'review'],
  ['9', 'review'],
  ['10', 'review'],
  ['11', 'review_unconfigured'],
  ['12', 'review_unconfigured'],
  ['"10"', 'review_unconfigured'],
  ['1000', 'review_unconfigured'],
  ['6.0', 'review'],
  ['5e0', 'review'],
  ['4', 'review_unconfigured'],
  ['3', 'review_unconfigured'],
  ['1', 'review_unconfigured'],
  ['0', 'review_unconfigured'],
  ['-6', 'review_unconfigured'],
  ['5.5', 'review_unconfigured'],
  ['4.9', 'review_unconfigured'],
  ['"6"', 'review_unconfigured'],
  ['"5"', 'review_unconfigured'],
  ['true', 'review_unconfigured'],
  ['null', 'review_unconfigured'],
  ['[6]', 'review_unconfigured'],
  ['{"major":6}', 'review_unconfigured'],
  [null, 'review_unconfigured'],
];

function starterAnswer(version: string | null): string {
  const field = version === null ? '' : `"schemaVersion":${version},`;
  const text = `{${field}"delivery":{"stages":[{"component":"review","stage":"required"}]}}`;
  try {
    return choosePath(JSON.parse(text), { tag: 'pin-13', commit: 'a'.repeat(40) }).path;
  } catch (error) {
    if (error instanceof StarterRefusal) return error.code;
    throw error;
  }
}

for (const [version, expected] of STARTER_ROWS)
  test(`starter oracle: schemaVersion ${version ?? '(missing)'} gives ${expected}`, () => {
    assert.equal(starterAnswer(version), expected);
  });

const ROOT = new URL('../../', import.meta.url);
// On Windows the real Git behind the launcher in `cmd`, as the contract-head tests use it.
const GIT =
  process.platform === 'win32'
    ? realGitBehind('C:\\Program Files\\Git\\cmd\\git.exe')
    : '/usr/bin/git';
const BASE_REF = 'refs/remotes/origin/main';
const OWNER = 'Owner-One';

function git(directory: string, ...args: string[]): void {
  const result = spawnSync(GIT, ['-C', directory, ...args], {
    encoding: 'utf8',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
      ),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_AUTHOR_NAME: 'Example Author',
      GIT_AUTHOR_EMAIL: 'author@example.invalid',
      GIT_COMMITTER_NAME: 'Example Author',
      GIT_COMMITTER_EMAIL: 'author@example.invalid',
    },
  });
  assert.equal(result.status, 0, result.stderr);
}

/** A records repository whose base holds this repository's configuration under another version. */
function recordsAt(
  t: TestContext,
  version: number,
): { readonly records: string; readonly head: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'config-version-oracle-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const records = join(root, 'records');
  mkdirSync(records);
  git(records, 'init', '--quiet');
  const own = JSON.parse(readFileSync(new URL('temrax.config.json', ROOT), 'utf8'));
  // Each older fixture needs exactly the fields its reader accepts.
  // Version 10 first allowed more than ten rounds and added the `agents` section.
  if (version < 10) {
    own.review.rounds = Math.min(own.review.rounds, 10);
    delete own.agents;
  }
  if (version < 9) delete own.router.budgetPolicy;
  if (version < 8) delete own.qa;
  if (version < 7) {
    delete own.work;
    delete own.observation.measurementLine;
    if (version < 6) delete own.security?.providerData;
    else if (own.security?.providerData) {
      for (const entry of own.security.providerData)
        entry.operations = entry.operations.filter((name: string) => name !== 'work');
      own.security.providerData = own.security.providerData.filter(
        (entry: { operations: string[] }) => entry.operations.length > 0,
      );
    }
  }
  const config = {
    ...own,
    schemaVersion: version,
    mergeGovernance: { ...own.mergeGovernance, approvers: [OWNER] },
  };
  // Version 4 is its own form (no version-5 sections): the schema package's fixture.
  const text =
    version < 5
      ? readFileSync(new URL('packages/schema/test/fixtures/config-v4/evidence.json', ROOT), 'utf8')
      : `${JSON.stringify(config, null, 2)}\n`;
  writeFileSync(join(records, 'temrax.config.json'), text);
  git(records, 'add', 'temrax.config.json');
  git(records, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base');
  git(records, 'update-ref', BASE_REF, 'HEAD');
  const head = join(root, 'head.json');
  writeFileSync(
    head,
    `${JSON.stringify({
      schemaVersion: 2,
      kind: 'contract-head',
      package: 'X1.1',
      scope: ['docs/'],
      risks: [],
      criteria: [],
      protective: false,
      surfaces: [],
      revision: 1,
      previous: null,
      authorizer: { role: 'architect', profile: 'openai-review' },
    })}\n`,
  );
  return { records, head };
}

/** The contract-head tool's answer for a base of this configuration version. */
const HEAD_ROWS: readonly (readonly [
  number,
  'stored' | 'contract_store_unconfigured' | 'config_unreadable',
])[] = [
  [5, 'stored'],
  [6, 'stored'],
  [7, 'stored'],
  [4, 'contract_store_unconfigured'],
  [8, 'stored'],
  [9, 'stored'],
  [10, 'stored'],
  // Versions 11 and 12 retain the contract store introduced in version 5, while the pinned starter still ends at 10.
  [11, 'stored'],
  [12, 'stored'],
  [13, 'config_unreadable'],
];

for (const [version, expected] of HEAD_ROWS)
  test(`contract-head oracle: a version-${version} base gives ${expected}`, async (t) => {
    const { records, head } = recordsAt(t, version);
    let answer: string;
    try {
      await writeHead({ repository: records, head, git: GIT });
      answer = 'stored';
    } catch (error) {
      if (!(error instanceof HeadRefusal)) throw error;
      answer = error.code;
    }
    assert.equal(answer, expected);
  });
