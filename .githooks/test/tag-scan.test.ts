// End-to-end: the pre-push hook and annotated tags. An annotated tag is an object with text of its
// own (name, tagger, message) beside the commit it names; a push that puts one on a ref has that
// text checked like a commit's metadata, nested tags included. A lightweight tag stays a ref to a
// commit. Real `git push` from a sandbox whose core.hooksPath is this folder, against a bare remote;
// gitleaks must be on PATH. Secret-shaped values are made at run time, so this file holds none.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  HOOKS_FOLDER,
  PRIVATE_WORD,
  createSandbox,
  fakeGithubToken,
  writePrivateList,
  type Sandbox,
} from './sandbox.ts';

// The sandbox's own configured identity (sandbox.ts).
const OWN_NAME = 'temrax-test';
const OWN_ADDRESS = '1+temrax-test@users.noreply.github.com';
const OTHER_NOREPLY = '2+someone-else@users.noreply.github.com';
const FOREIGN_ADDRESS = 'someone@example.org';
const FIXED_TIME = '1767225600 +0000';
const PRIVATE_HIT = 'private list rule line 2 [Z3]';

interface World {
  readonly sandbox: Sandbox;
  readonly remote: string;
  /** The commit main points at, already at the remote. */
  readonly base: string;
}

/** A sandbox with the hooks and the private list, and main pushed to a bare remote. */
function world(t: TestContext): World {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);
  const privateFile = writePrivateList(path.join(sandbox.root, 'private'));
  sandbox.git(['config', 'temrax.privateCheck', privateFile]);
  const remote = path.join(sandbox.root, 'remote.git');
  sandbox.git(['init', '-q', '--bare', remote], { cwd: sandbox.root });
  sandbox.write('notes.md', 'plain\n');
  sandbox.git(['add', 'notes.md']);
  output(sandbox, ['commit', '-q', '-m', 'Add notes']);
  const pushed = push({ sandbox, remote, base: '' }, 'main');
  assert.equal(pushed.status, 0, pushed.stderr);
  return { sandbox, remote, base: output(sandbox, ['rev-parse', 'HEAD']) };
}

function output(sandbox: Sandbox, args: readonly string[], input?: string, env = {}): string {
  const result = sandbox.git(args, { input, env: { ...sandbox.env, ...env } });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** `git tag -a`; the tagger comes from the committer variables in `env`. Answers the tag's ID. */
function annotate(
  w: World,
  name: string,
  message: string,
  target = 'HEAD',
  env: Record<string, string> = {},
): string {
  output(w.sandbox, ['tag', '-a', name, '-m', message, target], undefined, env);
  return output(w.sandbox, ['rev-parse', `refs/tags/${name}`]);
}

/**
 * A tag object written from its raw text, put on a local ref of its own. Answers its ID. Written
 * literally: Git's own object check would refuse a tag without a tagger before any push.
 */
function rawTag(w: World, localName: string, raw: string): string {
  const id = output(w.sandbox, ['hash-object', '-t', 'tag', '-w', '--literally', '--stdin'], raw);
  output(w.sandbox, ['update-ref', `refs/tags/${localName}`, id]);
  return id;
}

function tagger(name = OWN_NAME, address = OWN_ADDRESS): string {
  return `tagger ${name} <${address}> ${FIXED_TIME}`;
}

function push(w: World, refspec: string) {
  return w.sandbox.git(['push', '-q', '--no-follow-tags', w.remote, refspec]);
}

/** A dry run still runs pre-push; the remote itself refuses a tag object on a branch. */
function dryRun(w: World, refspec: string) {
  return w.sandbox.git(['push', '-q', '--dry-run', '--no-follow-tags', w.remote, refspec]);
}

/** Pushes with no hooks at all, as a seed of the remote. */
function pushWithoutHooks(w: World, refspec: string): void {
  w.sandbox.git(['config', 'core.hooksPath', path.join(w.sandbox.root, 'no-hooks')]);
  const result = push(w, refspec);
  w.sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);
  assert.equal(result.status, 0, result.stderr);
}

function remoteRefs(w: World): string[] {
  return output(w.sandbox, ['for-each-ref', '--format=%(refname)'], undefined, {
    GIT_DIR: w.remote,
  })
    .split('\n')
    .filter(Boolean);
}

function assertBlocked(
  w: World,
  result: { status: number | null; stderr: string },
  ref: string,
  expected: RegExp,
  hidden: readonly string[] = [PRIVATE_WORD],
): void {
  assert.notEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, expected);
  for (const text of hidden) assert.ok(!result.stderr.includes(text), 'a hit text was printed');
  assert.ok(!remoteRefs(w).includes(ref), `${ref} reached the remote`);
}

function assertPassed(w: World, result: { status: number | null; stderr: string }, ref: string) {
  assert.equal(result.status, 0, result.stderr);
  assert.ok(remoteRefs(w).includes(ref), `${ref} is not at the remote`);
}

const escaped = (text: string): string => text.replace(/[[\]()]/g, (c) => `\\${c}`);
/** The finding text `rest`, then ` in <place> <first twelve digits of id>`. */
const at = (place: string, id: string, rest = ''): RegExp =>
  new RegExp(`${escaped(rest)}.* in ${place} ${id.slice(0, 12)}`);

test('a private word in the tag message blocks; the same tag without it passes', (t) => {
  const w = world(t);
  const fault = annotate(w, 'v1', `Release by ${PRIVATE_WORD}`);
  annotate(w, 'v2', 'Release one');

  assertBlocked(w, push(w, 'v1'), 'refs/tags/v1', at('message of tag', fault, PRIVATE_HIT));
  assertPassed(w, push(w, 'v2'), 'refs/tags/v2');
});

test('a secret-shaped value in the tag message blocks; the twin without it passes', (t) => {
  const w = world(t);
  const token = fakeGithubToken();
  const fault = annotate(w, 'v1', `Release\n\ntoken = ${token}`);
  annotate(w, 'v2', 'Release\n\ntoken = kept in the vault');

  const blocked = push(w, 'v1');

  assertBlocked(w, blocked, 'refs/tags/v1', /gitleaks rule [\w-]+ \[Z0\] in message of tag/, [
    token,
  ]);
  assert.match(blocked.stderr, at('message of tag', fault));
  assertPassed(w, push(w, 'v2'), 'refs/tags/v2');
});

test('a tagger address outside the noreply rule blocks; noreply and GitHub taggers pass', (t) => {
  const w = world(t);
  const fault = annotate(w, 'v1', 'Release one', 'HEAD', { GIT_COMMITTER_EMAIL: FOREIGN_ADDRESS });
  annotate(w, 'v2', 'Release one', 'HEAD', { GIT_COMMITTER_EMAIL: OTHER_NOREPLY });
  annotate(w, 'v3', 'Release one', 'HEAD', {
    GIT_COMMITTER_NAME: 'GitHub',
    GIT_COMMITTER_EMAIL: 'noreply@github.com',
  });

  assertBlocked(
    w,
    push(w, 'v1'),
    'refs/tags/v1',
    at('tagger of tag', fault, 'identity rule noreply-address [S0]'),
  );
  assertPassed(w, push(w, 'v2'), 'refs/tags/v2');
  assertPassed(w, push(w, 'v3'), 'refs/tags/v3');
});

test('an app bot can tag only with its numeric ID', (t) => {
  const w = world(t);
  const withoutId = 'example-app[bot]@users.noreply.github.com';
  const fault = annotate(w, 'v1', 'Release one', 'HEAD', { GIT_COMMITTER_EMAIL: withoutId });
  annotate(w, 'v2', 'Release one', 'HEAD', { GIT_COMMITTER_EMAIL: `12345678+${withoutId}` });

  assertBlocked(
    w,
    push(w, 'v1'),
    'refs/tags/v1',
    at('tagger of tag', fault, 'identity rule noreply-address [S0]'),
  );
  assertPassed(w, push(w, 'v2'), 'refs/tags/v2');
});

test('a tag object without a tagger blocks; its twin with a tagger passes', (t) => {
  const w = world(t);
  const fault = rawTag(w, 'v1', `object ${w.base}\ntype commit\ntag v1\n\nRelease one\n`);
  rawTag(w, 'v2', `object ${w.base}\ntype commit\ntag v2\n${tagger()}\n\nRelease one\n`);

  assertBlocked(
    w,
    push(w, 'v1'),
    'refs/tags/v1',
    at('tagger of tag', fault, 'noreply-address [S0]'),
  );
  assertPassed(w, push(w, 'v2'), 'refs/tags/v2');
});

test('a clean annotated tag passes on a tag and on a branch; a private word blocks on both', (t) => {
  const w = world(t);
  annotate(w, 'clean', 'Release one');
  const fault = annotate(w, 'dirty', `Release for ${PRIVATE_WORD}`);

  const onBranch = dryRun(w, 'clean:refs/heads/release');

  assertPassed(w, push(w, 'clean'), 'refs/tags/clean');
  assert.equal(onBranch.status, 0, onBranch.stderr);
  assertBlocked(w, push(w, 'dirty'), 'refs/tags/dirty', at('message of tag', fault, PRIVATE_HIT));
  assertBlocked(
    w,
    dryRun(w, 'dirty:refs/heads/other'),
    'refs/heads/other',
    at('message of tag', fault, PRIVATE_HIT),
  );
});

test('a nested tag: a private word in the inner message blocks the outer; clean nesting passes', (t) => {
  const w = world(t);
  const inner = annotate(w, 'inner', `Inner by ${PRIVATE_WORD}`);
  const outer = annotate(w, 'outer', 'Outer release', inner);
  const cleanInner = annotate(w, 'inner-clean', 'Inner release');
  annotate(w, 'outer-clean', 'Outer release', cleanInner);

  const blocked = push(w, 'outer');

  assertBlocked(w, blocked, 'refs/tags/outer', at('message of tag', inner, PRIVATE_HIT));
  assert.ok(!blocked.stderr.includes(`of tag ${outer.slice(0, 12)} line`), blocked.stderr);
  assertPassed(w, push(w, 'outer-clean'), 'refs/tags/outer-clean');
});

test('a nested tag: a foreign tagger of the inner tag blocks the outer', (t) => {
  const w = world(t);
  const inner = annotate(w, 'inner', 'Inner release', 'HEAD', {
    GIT_COMMITTER_EMAIL: FOREIGN_ADDRESS,
  });
  annotate(w, 'outer', 'Outer release', inner);
  const cleanInner = annotate(w, 'inner-clean', 'Inner release', 'HEAD', {
    GIT_COMMITTER_EMAIL: OTHER_NOREPLY,
  });
  annotate(w, 'outer-clean', 'Outer release', cleanInner);

  assertBlocked(
    w,
    push(w, 'outer'),
    'refs/tags/outer',
    at('tagger of tag', inner, 'noreply-address'),
  );
  assertPassed(w, push(w, 'outer-clean'), 'refs/tags/outer-clean');
});

test('a private word in the name inside the tag object blocks under a clean ref name', (t) => {
  const w = world(t);
  const body = `${tagger()}\n\nRelease one\n`;
  const fault = rawTag(w, 'v1', `object ${w.base}\ntype commit\ntag ${PRIVATE_WORD}\n${body}`);
  rawTag(w, 'v2', `object ${w.base}\ntype commit\ntag v2\n${body}`);

  assertBlocked(w, push(w, 'v1'), 'refs/tags/v1', at('name in tag', fault, PRIVATE_HIT));
  assertPassed(w, push(w, 'v2'), 'refs/tags/v2');
});

test('a private word in a further header of the tag object blocks; the twin passes', (t) => {
  const w = world(t);
  const head = `object ${w.base}\ntype commit\ntag v1\n${tagger()}`;
  const fault = rawTag(w, 'v1', `${head}\nnote ${PRIVATE_WORD}\n\nRelease one\n`);
  rawTag(w, 'v2', `${head}\nnote plain\n\nRelease one\n`);

  assertBlocked(w, push(w, 'v1'), 'refs/tags/v1', at('header of tag', fault, PRIVATE_HIT));
  assertPassed(w, push(w, 'v2'), 'refs/tags/v2');
});

test('the own tagger name takes the general rules only; with another address it is a hit', (t) => {
  const w = world(t);
  // The own configured name holds a private word, as the account login does on a real host.
  output(w.sandbox, ['config', 'user.name', PRIVATE_WORD]);
  annotate(w, 'own', 'Release one');
  const other = annotate(w, 'other', 'Release one', 'HEAD', { GIT_COMMITTER_EMAIL: OTHER_NOREPLY });
  const renamed = annotate(w, 'renamed', 'Release one', 'HEAD', {
    GIT_COMMITTER_NAME: `${PRIVATE_WORD} two`,
  });

  assertPassed(w, push(w, 'own'), 'refs/tags/own');
  assertBlocked(
    w,
    push(w, 'other'),
    'refs/tags/other',
    at('tagger name of tag', other, PRIVATE_HIT),
  );
  assertBlocked(
    w,
    push(w, 'renamed'),
    'refs/tags/renamed',
    at('tagger name of tag', renamed, PRIVATE_HIT),
  );
});

test('a configured name with a trailing space is not the name Git writes: it is a hit', (t) => {
  const w = world(t);
  // Git trims the space when it writes the tagger; the name as stored keeps it.
  output(w.sandbox, ['config', 'user.name', `${PRIVATE_WORD} `]);
  const spaced = annotate(w, 'spaced', 'Release one');
  output(w.sandbox, ['config', 'user.name', PRIVATE_WORD]);
  annotate(w, 'exact', 'Release one');
  output(w.sandbox, ['config', 'user.name', `${PRIVATE_WORD} `]);

  assertBlocked(
    w,
    push(w, 'spaced'),
    'refs/tags/spaced',
    at('tagger name of tag', spaced, PRIVATE_HIT),
  );
  output(w.sandbox, ['config', 'user.name', PRIVATE_WORD]);
  assertPassed(w, push(w, 'exact'), 'refs/tags/exact');
});

/** A tag object written from raw bytes, which need not be UTF-8, on a local ref of its own. */
function rawTagBytes(w: World, localName: string, raw: Buffer): string {
  const result = spawnSync('git', ['hash-object', '-t', 'tag', '-w', '--literally', '--stdin'], {
    cwd: w.sandbox.repository,
    env: w.sandbox.env,
    input: raw,
    windowsHide: true,
  });
  assert.equal(result.status, 0, String(result.stderr));
  const id = result.stdout.toString('utf8').trim();
  output(w.sandbox, ['update-ref', `refs/tags/${localName}`, id]);
  return id;
}

/** Sets user.name to raw bytes, which need not be UTF-8: a later entry wins. */
function configureNameBytes(w: World, name: Buffer): void {
  const file = path.join(w.sandbox.repository, '.git', 'config');
  appendFileSync(file, Buffer.concat([Buffer.from('[user]\n\tname = '), name, Buffer.from('\n')]));
}

test('a name that is not exact UTF-8 names no own identity, in the configuration or the tag', (t) => {
  const w = world(t);
  const word = Buffer.from(PRIVATE_WORD);
  const invalid = Buffer.from([0xff]);
  const replacement = '\u{fffd}';
  const head = `object ${w.base}\ntype commit\ntag v1\n`;
  // The stored name ends in a byte that is no UTF-8; the tagger name ends in the replacement
  // character a lossy decoding would make of it.
  configureNameBytes(w, Buffer.concat([word, invalid]));
  const stored = rawTag(
    w,
    'stored',
    `${head}${tagger(`${PRIVATE_WORD}${replacement}`)}\n\nRelease one\n`,
  );
  const storedResult = push(w, 'stored');
  // The other way round: the stored name ends in the replacement character, the tag object in
  // the byte.
  output(w.sandbox, ['config', '--replace-all', 'user.name', `${PRIVATE_WORD}${replacement}`]);
  const inTag = rawTagBytes(
    w,
    'in-tag',
    Buffer.concat([
      Buffer.from(`${head}tagger `),
      word,
      invalid,
      Buffer.from(` <${OWN_ADDRESS}> ${FIXED_TIME}\n\nRelease one\n`),
    ]),
  );
  const inTagResult = push(w, 'in-tag');
  // Twin: the exact name passes.
  output(w.sandbox, ['config', '--replace-all', 'user.name', PRIVATE_WORD]);
  rawTag(w, 'exact', `${head}${tagger(PRIVATE_WORD)}\n\nRelease one\n`);

  assertBlocked(w, storedResult, 'refs/tags/stored', at('tagger name of tag', stored, PRIVATE_HIT));
  assertBlocked(w, inTagResult, 'refs/tags/in-tag', at('tagger name of tag', inTag, PRIVATE_HIT));
  assertPassed(w, push(w, 'exact'), 'refs/tags/exact');
});

test('the own tagger address takes the general rules only; as another address it is a hit', (t) => {
  const w = world(t);
  const privateAddress = `${PRIVATE_WORD}@users.noreply.github.com`;
  output(w.sandbox, ['config', 'user.email', privateAddress]);
  annotate(w, 'own', 'Release one');

  assertPassed(w, push(w, 'own'), 'refs/tags/own');

  output(w.sandbox, ['config', 'user.email', OWN_ADDRESS]);
  const foreign = annotate(w, 'foreign', 'Release one', 'HEAD', {
    GIT_COMMITTER_EMAIL: privateAddress,
  });

  assertBlocked(
    w,
    push(w, 'foreign'),
    'refs/tags/foreign',
    at('tagger address of tag', foreign, PRIVATE_HIT),
  );
});

test('a tag the destination already holds is checked again under a new name', (t) => {
  const w = world(t);
  const fault = annotate(w, 'seeded', `Release by ${PRIVATE_WORD}`);
  annotate(w, 'seeded-clean', 'Release one');
  pushWithoutHooks(w, 'seeded');
  pushWithoutHooks(w, 'seeded-clean');

  assertBlocked(
    w,
    push(w, 'seeded:refs/tags/again'),
    'refs/tags/again',
    at('message of tag', fault),
  );
  assertPassed(w, push(w, 'seeded-clean:refs/tags/again-clean'), 'refs/tags/again-clean');
});

test('a tag object whose type header differs from its target blocks; the true twin passes', (t) => {
  const w = world(t);
  const inner = annotate(w, 'inner', 'Inner release');
  rawTag(w, 'v1', `object ${inner}\ntype commit\ntag v1\n${tagger()}\n\nRelease one\n`);
  rawTag(w, 'v2', `object ${inner}\ntype tag\ntag v2\n${tagger()}\n\nRelease one\n`);

  const blocked = push(w, 'v1');

  assert.notEqual(blocked.status, 0, blocked.stderr);
  assert.ok(!remoteRefs(w).includes('refs/tags/v1'));
  assertPassed(w, push(w, 'v2'), 'refs/tags/v2');
});

test('a lightweight tag is checked as before: a clean commit passes, a hit in it blocks', (t) => {
  const w = world(t);
  output(w.sandbox, ['tag', 'light']);
  w.sandbox.git(['config', 'core.hooksPath', path.join(w.sandbox.root, 'no-hooks')]);
  w.sandbox.write('later.md', 'later\n');
  w.sandbox.git(['add', 'later.md']);
  output(w.sandbox, ['commit', '-q', '-m', `Later by ${PRIVATE_WORD}`]);
  w.sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);
  output(w.sandbox, ['tag', 'light-dirty']);

  assertPassed(w, push(w, 'light'), 'refs/tags/light');
  const blocked = push(w, 'light-dirty');
  assertBlocked(w, blocked, 'refs/tags/light-dirty', /\[Z3\] in message of [0-9a-f]{12} line 1/);
  assert.ok(!blocked.stderr.includes(' of tag '), blocked.stderr);
});
