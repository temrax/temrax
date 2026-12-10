// Counter-test (Gegenprobe) for the pre-push check of annotated tags. The oracle is written from the
// text of .githooks/README.md alone (section "Annotated tags", the paragraph on object-not-commit,
// "Search list" and "Output and exit codes"), not from the hook's code. Each case builds real
// objects in a sandbox, pushes them to a bare remote below the sandbox root and compares the
// hook's exit status and its findings with the oracle's verdict.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import {
  createSandbox,
  fakeGithubToken,
  HOOKS_FOLDER,
  PRIVATE_WORD,
  writePrivateList,
  type Sandbox,
} from './sandbox.ts';

// ---------------------------------------------------------------------------------------------
// Oracle

interface Identity {
  readonly name: string;
  readonly email: string;
}

/** One tag object as raw fields. The header `object <target>` stands for the named object's ID. */
interface TagSpec {
  /** Header lines in their order, `object` included. */
  readonly headers: readonly string[];
  /** Everything after the blank line that ends the headers. */
  readonly message: string;
  /** Made with `git tag -a` instead of a raw object; the object must equal the raw fields. */
  readonly porcelain?: Porcelain;
}

interface Porcelain {
  readonly name: string;
  readonly tagger: Identity;
  /** Leave the tagger to the configured identity instead of GIT_COMMITTER_NAME/EMAIL. */
  readonly fromConfig: boolean;
}

/** What one push puts on one ref. */
interface PushPlan {
  /**
   * The tag object the ref names first, each next one named by the one before it; the last one
   * names the commit. Empty for a lightweight tag.
   */
  readonly chain: readonly TagSpec[];
  /** Message of the commit at the end of the chain; its author and committer are clean. */
  readonly commitMessage: string;
  /** Whether the destination already holds the pushed object, and so the commit. */
  readonly destinationHolds: boolean;
  /** The sandbox's configured `user.name` and `user.email`. */
  readonly own: OwnIdentity;
}

/**
 * The configured identity. README: a stored name that is not exact UTF-8 names no own identity,
 * so its name is undefined and equals no tagger name.
 */
interface OwnIdentity {
  readonly name: string | undefined;
  readonly email: string;
}

interface Verdict {
  readonly exit: 0 | 1 | 2;
  /** Findings as `<rule> | <place> | <object>`, sorted; `<object>` is `tag <index>` or `commit`. */
  readonly hits: readonly string[];
}

interface ListRule {
  readonly list: string;
  readonly ruleClass: string;
  readonly pattern: RegExp;
}

/** The list `writePrivateList` writes: rule line 2, class Z3, case-insensitive. */
const PRIVATE_RULES: readonly ListRule[] = [
  { list: 'private', ruleClass: 'Z3', pattern: new RegExp(PRIVATE_WORD, 'i') },
];

/** README "Search list": `<class> <flags> <pattern>`, flags `i` or `-`, matched per line. */
const GENERAL_RULES: readonly ListRule[] = readFileSync(
  path.join(HOOKS_FOLDER, 'lists', 'general.txt'),
  'utf8',
)
  .split(/\r?\n/)
  .filter((line) => line.trim() !== '' && !line.startsWith('#'))
  .map((line) => {
    const rule = /^(\S+) ([i-]) (.+)$/.exec(line);
    if (rule === null) throw new Error('a general rule the oracle cannot read');
    const [, ruleClass = '', flags = '', pattern = ''] = rule;
    return { list: 'general', ruleClass, pattern: new RegExp(pattern, flags === 'i' ? 'i' : '') };
  });

/** gitleaks, as far as the fixtures need it: the token shape of `fakeGithubToken`. */
const GITLEAKS_SHAPE = /\bghp_[0-9A-Za-z]{36}\b/;

/** README "Annotated tags": "Git's form `tagger <name> <<address>> <seconds> <zone>`". */
const GIT_TAGGER = /^tagger (.+) <([^<>]*)> ([0-9]+) ([+-][0-9]{4})$/;

const NOREPLY_RULE = 'noreply-address [S0]';
/** The README names no class and no place format for this rule; only the rule name is compared. */
const OBJECT_NOT_COMMIT = 'object-not-commit | ref | -';

type Scope = 'whole list' | 'general rules only';

function scan(text: string, scope: Scope, squashSuffix: boolean): string[] {
  const rules = scope === 'whole list' ? [...PRIVATE_RULES, ...GENERAL_RULES] : GENERAL_RULES;
  const hits: string[] = [];
  text.split('\n').forEach((line, index) => {
    for (const rule of rules) {
      // "In a commit message, the pull request number class (Z10) skips exactly that suffix, once,
      // at the end of line 1; every other rule still reads it."
      const skip = squashSuffix && index === 0 && rule.ruleClass === 'Z10';
      const read = skip ? line.replace(/ \(#[0-9]+\)$/, '') : line;
      if (rule.pattern.test(read)) hits.push(`${rule.list} [${rule.ruleClass}]`);
    }
    if (GITLEAKS_SHAPE.test(line)) hits.push('gitleaks');
  });
  return hits;
}

/**
 * "a GitHub `noreply` address or GitHub's service address `noreply@github.com`, both compared
 * without case"
 */
function isNoreplyAddress(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower === 'noreply@github.com') return true;
  return /^(?:[0-9]+\+)?[a-z0-9-]+@users\.noreply\.github\.com$/.test(lower);
}

interface Field {
  readonly key: string;
  readonly value: string;
  readonly line: string;
}

function fieldsOf(tag: TagSpec): Field[] {
  return tag.headers.map((line) => {
    const space = line.indexOf(' ');
    return {
      key: space < 0 ? line : line.slice(0, space),
      value: space < 0 ? '' : line.slice(space + 1),
      line,
    };
  });
}

/**
 * False for a tag object "whose first headers are out of order or whose `type` header names
 * another type than the object it names has": one Git cannot follow down to a commit.
 */
function headersHold(fields: readonly Field[], namedType: string): boolean {
  const [first, second, third] = fields;
  return (
    first?.key === 'object' &&
    second?.key === 'type' &&
    third?.key === 'tag' &&
    second.value === namedType
  );
}

/** Adds the findings of one tag object that Git can follow. */
function judgeTag(tag: TagSpec, where: string, own: OwnIdentity, hits: Set<string>): void {
  const fields = fieldsOf(tag);
  const add = (rules: readonly string[], place: string): void => {
    for (const rule of rules) hits.add(`${rule} | ${place} | ${where}`);
  };
  const tagIndex = fields.findIndex((field) => field.key === 'tag');
  const taggerIndex = fields[tagIndex + 1]?.key === 'tagger' ? tagIndex + 1 : -1;
  // "the tag's own name in its `tag` header, and every header line beyond `object`, `type`, `tag`
  // and the `tagger` line directly after `tag`, against the search list and gitleaks (place
  // `header of tag <id>`); a `tagger` line anywhere else is such a further header"
  fields.forEach((field, index) => {
    if (field.key === 'tag') add(scan(field.value, 'whole list', false), 'name in tag');
    const further = !['object', 'type', 'tag'].includes(field.key) && index !== taggerIndex;
    if (further) add(scan(field.line, 'whole list', false), 'header of tag');
  });
  // "A tag object without a `tagger` line directly after its `tag` header, or with a tagger line
  // not in Git's form ..., fails that rule; such a line is scanned whole against the whole search
  // list and gitleaks (place `tagger of tag <id>`), with no own-identity exemption"
  const tagger = fields[taggerIndex];
  const form = tagger === undefined ? null : GIT_TAGGER.exec(tagger.line);
  if (tagger === undefined) {
    hits.add(`${NOREPLY_RULE} | tagger of tag | ${where}`);
  } else if (form === null) {
    hits.add(`${NOREPLY_RULE} | tagger of tag | ${where}`);
    add(scan(tagger.line, 'whole list', false), 'tagger of tag');
  } else {
    const [, name = '', address = ''] = form;
    if (!isNoreplyAddress(address)) hits.add(`${NOREPLY_RULE} | tagger of tag | ${where}`);
    // "the own configured address (`user.email`, compared without case) is scanned with the
    // general rules and gitleaks only. The tagger name of the own configured identity, the name
    // exactly equal to `user.name` with the own address, is identity metadata in the same way"
    const ownAddress = address.toLowerCase() === own.email.toLowerCase();
    const ownName = ownAddress && name === own.name;
    add(
      scan(address, ownAddress ? 'general rules only' : 'whole list', false),
      'tagger address of tag',
    );
    add(scan(name, ownName ? 'general rules only' : 'whole list', false), 'tagger name of tag');
  }
  // "the message, everything after the headers (a signature appended to it included) ...; the
  // squash suffix exemption of commit messages does not apply to it"
  add(scan(tag.message, 'whole list', false), 'message of tag');
}

function oracle(plan: PushPlan): Verdict {
  // "The rule for every ref above comes first: a pushed tag object that Git cannot follow down to
  // a commit, among them one whose first headers are out of order or whose `type` header names
  // another type than the object it names has, is refused by `object-not-commit` (exit 1), and its
  // text is not read."
  const followable = plan.chain.every((tag, index) =>
    headersHold(fieldsOf(tag), index + 1 < plan.chain.length ? 'tag' : 'commit'),
  );
  if (!followable) return { exit: 1, hits: [OBJECT_NOT_COMMIT] };
  // "For a tag object that passes it, the hook reads the headers itself: ... still block the push
  // (exit 2), as a second guard." Every form that guard reads is one the sentence before names as
  // refused by object-not-commit, so no tag object of this oracle reaches it.
  const hits = new Set<string>();
  plan.chain.forEach((tag, index) => {
    // "checks that tag object and, when it names another tag object ..., that one too, and so on
    // down to the commit. Each tag object is checked whether or not the destination already
    // holds it"
    judgeTag(tag, `tag ${index}`, plan.own, hits);
  });
  // "in addition to the commits the push brings, which are checked as before"; a lightweight tag
  // "is checked like any ref to a commit, unchanged".
  if (!plan.destinationHolds) {
    for (const rule of scan(plan.commitMessage, 'whole list', true)) {
      hits.add(`${rule} | commit | commit`);
    }
  }
  return { exit: hits.size > 0 ? 1 : 0, hits: [...hits].sort() };
}

// ---------------------------------------------------------------------------------------------
// Fixtures

const TARGET = '<target>';
const TIME = '1700000000 +0000';
const BASE_MESSAGE = 'Base commit\n';
const SPLIT_WORD = `${PRIVATE_WORD.slice(0, 5)} ${PRIVATE_WORD.slice(5)}`;
const HYPHEN_WORD = `${PRIVATE_WORD.slice(0, 5)}-${PRIVATE_WORD.slice(5)}`;

function noreply(id: number, login: string): string {
  return `${id}+${login}@users.noreply.github.com`;
}

const TESS: Identity = { name: 'Tess Tagger', email: noreply(2, 'tess') };
const OWN_PRIVATE: Identity = { name: `${PRIVATE_WORD} tester`, email: noreply(1, PRIVATE_WORD) };

function taggerLine(who: Identity): string {
  return `tagger ${who.name} <${who.email}> ${TIME}`;
}

interface TagFields {
  readonly type?: string;
  readonly name?: string;
  /** The whole tagger line; null leaves it out. */
  readonly tagger?: string | null;
  readonly extra?: readonly string[];
  readonly message?: string;
}

function rawTag(fields: TagFields = {}): TagSpec {
  const tagger = fields.tagger === undefined ? taggerLine(TESS) : fields.tagger;
  return {
    headers: [
      `object ${TARGET}`,
      `type ${fields.type ?? 'commit'}`,
      `tag ${fields.name ?? 'v1'}`,
      ...(tagger === null ? [] : [tagger]),
      ...(fields.extra ?? []),
    ],
    message: fields.message ?? 'Release one\n',
  };
}

interface PorcelainFields {
  readonly type?: string;
  readonly name?: string;
  readonly tagger?: Identity;
  readonly fromConfig?: boolean;
  readonly message?: string;
}

function porcelainTag(fields: PorcelainFields = {}): TagSpec {
  const name = fields.name ?? 'v1';
  const tagger = fields.tagger ?? TESS;
  return {
    ...rawTag({
      type: fields.type ?? 'commit',
      name,
      tagger: taggerLine(tagger),
      message: fields.message ?? 'Release one\n',
    }),
    porcelain: { name, tagger, fromConfig: fields.fromConfig === true },
  };
}

// ---------------------------------------------------------------------------------------------
// Sandbox world: a repository with the hooks, a private list and a bare remote below its root

interface World {
  readonly sandbox: Sandbox;
  readonly remote: string;
}

function must(
  world: World,
  args: readonly string[],
  input?: string,
  env?: NodeJS.ProcessEnv,
): string {
  const result = world.sandbox.git(args, {
    ...(input === undefined ? {} : { input }),
    ...(env === undefined ? {} : { env }),
  });
  if (result.status !== 0) {
    throw new Error(`git ${args[0] ?? ''} failed: ${redact(result.stderr, [])}`);
  }
  return result.stdout.trim();
}

function openWorld(t: TestContext): World {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const world: World = { sandbox, remote: path.join(sandbox.root, 'remote.git') };
  must(world, ['init', '-q', '--bare', world.remote]);
  must(world, ['remote', 'add', 'origin', world.remote]);
  must(world, ['config', 'core.hooksPath', HOOKS_FOLDER]);
  must(world, [
    'config',
    'temrax.privateCheck',
    writePrivateList(path.join(sandbox.root, 'private')),
  ]);
  return world;
}

/**
 * The configured name exactly as stored (README: "exactly equal to `user.name` as stored"), not
 * trimmed; undefined when the stored bytes are not exact UTF-8.
 */
function configuredName(world: World): string | undefined {
  const result = spawnSync('git', ['config', '--get', '--null', 'user.name'], {
    cwd: world.sandbox.repository,
    env: world.sandbox.env,
    windowsHide: true,
  });
  assert.equal(result.status, 0, 'user.name is set');
  const bytes = result.stdout;
  assert.equal(bytes[bytes.length - 1], 0, 'git config answers with its terminator');
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, -1));
  } catch {
    return undefined;
  }
}

function configured(world: World): OwnIdentity {
  return {
    name: configuredName(world),
    email: must(world, ['config', 'user.email']),
  };
}

/** A commit with an empty tree, made without hooks by the sandbox's clean default identity. */
function writeCommit(world: World, message: string): string {
  const author = configured(world);
  const tree = must(world, ['mktree'], '');
  const env = {
    ...world.sandbox.env,
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_AUTHOR_DATE: `@${TIME}`,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
    GIT_COMMITTER_DATE: `@${TIME}`,
  };
  return must(world, ['commit-tree', tree, '-F', '-'], message, env);
}

function serialize(tag: TagSpec, target: string): string {
  const headers = tag.headers.map((line) => line.replace(TARGET, target));
  return `${headers.join('\n')}\n\n${tag.message}`;
}

function writeTag(world: World, tag: TagSpec, target: string): string {
  const raw = serialize(tag, target);
  const hashArgs = ['hash-object', '-t', 'tag', '--literally', '--stdin'];
  if (tag.porcelain === undefined) return must(world, [...hashArgs, '-w'], raw);
  const { name, tagger, fromConfig } = tag.porcelain;
  const env = {
    ...world.sandbox.env,
    GIT_COMMITTER_DATE: `@${TIME}`,
    ...(fromConfig ? {} : { GIT_COMMITTER_NAME: tagger.name, GIT_COMMITTER_EMAIL: tagger.email }),
  };
  must(world, ['tag', '-a', '--cleanup=verbatim', '-F', '-', name, target], tag.message, env);
  const id = must(world, ['rev-parse', `refs/tags/${name}`]);
  assert.equal(
    id,
    must(world, hashArgs, raw),
    'git tag -a wrote other fields than the oracle read',
  );
  return id;
}

/** Writes the chain from its end; returns the IDs in chain order. */
function writeChain(world: World, chain: readonly TagSpec[], commit: string): string[] {
  const ids: string[] = [];
  let target = commit;
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const tag = chain[index];
    if (tag === undefined) continue;
    target = writeTag(world, tag, target);
    ids.unshift(target);
  }
  return ids;
}

interface Pushed {
  readonly status: number | null;
  readonly output: string;
  readonly hookExit: number | undefined;
}

let traceCount = 0;

/** A real push; Git's trace2 events give the pre-push hook's own exit code. */
function push(world: World, args: readonly string[]): Pushed {
  traceCount += 1;
  const trace = path.join(world.sandbox.root, `trace2-${traceCount}.json`);
  const result = world.sandbox.git(['push', ...args], {
    env: { ...world.sandbox.env, GIT_TRACE2_EVENT: trace },
  });
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    hookExit: hookExit(trace),
  };
}

function hookExit(trace: string): number | undefined {
  if (!existsSync(trace)) return undefined;
  const events: Record<string, unknown>[] = [];
  for (const line of readFileSync(trace, 'utf8').split('\n')) {
    try {
      events.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // an empty or partial line
    }
  }
  const start = events.find(
    (event) =>
      event['event'] === 'child_start' &&
      event['child_class'] === 'hook' &&
      event['hook_name'] === 'pre-push',
  );
  if (start === undefined) return undefined;
  const exit = events.find(
    (event) =>
      event['event'] === 'child_exit' &&
      event['sid'] === start['sid'] &&
      event['child_id'] === start['child_id'],
  );
  const code = exit?.['code'];
  return typeof code === 'number' ? code : undefined;
}

// README "Output and exit codes": "A finding names list, rule line, class, place and line".
const FINDING =
  /^temrax-hook: blocked: (.+?) rule (line [0-9]+|\S+) \[([^\]]+)\] in (.+?)(?: line [0-9]+)?$/;
const TAG_PLACE =
  /^(message of tag|name in tag|header of tag|tagger of tag|tagger address of tag|tagger name of tag) ([0-9a-f]{12})$/;

function findings(output: string, ids: readonly string[], commit: string): string[] {
  const keys = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const finding = FINDING.exec(line.trim());
    if (finding === null) continue;
    const [, list = '', rule = '', ruleClass = '', place = ''] = finding;
    const source =
      list === 'private list'
        ? `private [${ruleClass}]`
        : list === 'gitleaks'
          ? 'gitleaks'
          : list.startsWith('general')
            ? `general [${ruleClass}]`
            : rule === 'object-not-commit'
              ? rule
              : `${rule} [${ruleClass}]`;
    const tagPlace = TAG_PLACE.exec(place);
    let where = `${place} | -`;
    if (tagPlace !== null) {
      const [, kind = '', short = ''] = tagPlace;
      const index = ids.findIndex((id) => id.startsWith(short));
      where = `${kind} | ${index < 0 ? 'unknown tag' : `tag ${index}`}`;
    } else if (/\bcommit\b/.test(place) || place.endsWith(` of ${commit.slice(0, 12)}`)) {
      // A commit place names the commit, by the word or by its ID; never a tag object.
      where = 'commit | commit';
    } else if (/\bref\b/.test(place)) {
      where = 'ref | -';
    }
    keys.add(`${source} | ${where}`);
  }
  return [...keys].sort();
}

function redact(text: string, secrets: readonly string[]): string {
  let shown = text.replace(new RegExp(PRIVATE_WORD, 'gi'), '<private word>');
  for (const secret of secrets) shown = shown.split(secret).join('<secret>');
  return shown;
}

interface Case {
  readonly chain: readonly TagSpec[];
  readonly commitMessage?: string;
  /** Overrides the sandbox's `user.name` and `user.email` after the commit is made. */
  readonly own?: Identity;
  /** Raw bytes appended to the configuration as `user.name` after `own`; need not be UTF-8. */
  readonly ownNameBytes?: Uint8Array;
  /** Push the top object to a branch (with --dry-run: the remote itself refuses a non-commit). */
  readonly toBranch?: boolean;
  /** The destination fetches the top object under another tag name before the push. */
  readonly destinationHolds?: boolean;
  /** Write the tag ref as a loose file, for a tag object Git's update-ref cannot parse. */
  readonly refFile?: boolean;
  readonly secrets?: readonly string[];
}

function check(t: TestContext, testCase: Case): void {
  const world = openWorld(t);
  const commitMessage = testCase.commitMessage ?? BASE_MESSAGE;
  const commit = writeCommit(world, commitMessage);
  if (testCase.own !== undefined) {
    must(world, ['config', 'user.name', testCase.own.name]);
    must(world, ['config', 'user.email', testCase.own.email]);
  }
  if (testCase.ownNameBytes !== undefined) {
    const file = path.join(world.sandbox.repository, '.git', 'config');
    const entry = [Buffer.from('[user]\n\tname = '), testCase.ownNameBytes, Buffer.from('\n')];
    appendFileSync(file, Buffer.concat(entry));
  }
  const ids = writeChain(world, testCase.chain, commit);
  const top = ids[0] ?? commit;
  const destinationHolds = testCase.destinationHolds === true;
  if (destinationHolds) {
    must(world, ['update-ref', 'refs/tags/held', top]);
    must(
      world,
      ['fetch', '-q', world.sandbox.repository, 'refs/tags/held:refs/tags/held'],
      undefined,
      {
        ...world.sandbox.env,
        GIT_DIR: world.remote,
      },
    );
  }
  const refName = testCase.chain[0]?.porcelain?.name ?? 'v1';
  if (testCase.refFile === true) {
    // Git refuses to name a tag object it cannot parse; the loose ref file names it anyway.
    const folder = path.join(world.sandbox.repository, '.git', 'refs', 'tags');
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, refName), `${top}\n`);
  } else {
    must(world, ['update-ref', `refs/tags/${refName}`, top]);
  }
  const args =
    testCase.toBranch === true
      ? ['--dry-run', 'origin', `refs/tags/${refName}:refs/heads/feature`]
      : ['origin', `refs/tags/${refName}`];

  const verdict = oracle({
    chain: testCase.chain,
    commitMessage,
    destinationHolds,
    own: configured(world),
  });
  const pushed = push(world, args);
  const secrets = testCase.secrets ?? [];
  const shown = redact(pushed.output, secrets);

  assert.equal(pushed.hookExit, verdict.exit, `pre-push exit code; output:\n${shown}`);
  if (verdict.exit !== 2) {
    const found = findings(pushed.output, ids, commit);
    assert.deepEqual(found, verdict.hits, `findings; output:\n${shown}`);
  }
  if (verdict.exit === 0) assert.equal(pushed.status, 0, `git push failed; output:\n${shown}`);
  assert.ok(!pushed.output.toLowerCase().includes(PRIVATE_WORD), 'output shows the private word');
  for (const secret of secrets) assert.ok(!pushed.output.includes(secret), 'output shows a secret');
}

// ---------------------------------------------------------------------------------------------
// Cases

describe('tag message', () => {
  test('a private word in the message blocks', (t) => {
    check(t, { chain: [porcelainTag({ message: `Release ${PRIVATE_WORD}\n` })] });
  });
  test('twin: the word split in two passes', (t) => {
    check(t, { chain: [porcelainTag({ message: `Release ${SPLIT_WORD}\n` })] });
  });

  test('a token-shaped value in the message blocks', (t) => {
    const token = fakeGithubToken();
    check(t, { chain: [rawTag({ message: `Release one\n\nSee ${token}\n` })], secrets: [token] });
  });
  test('twin: the same value without the token separator passes', (t) => {
    const near = fakeGithubToken().replace('_', ' ');
    check(t, { chain: [rawTag({ message: `Release one\n\nSee ${near}\n` })], secrets: [near] });
  });

  test('a squash suffix at the end of line 1 of a tag message is a hit', (t) => {
    const suffix = ` (#${String(1000 + Math.floor(Math.random() * 9000))})`;
    check(t, { chain: [rawTag({ message: `Ship the release${suffix}\n` })] });
  });
  test('twin: the same line as a commit message under a lightweight tag passes', (t) => {
    const suffix = ` (#${String(1000 + Math.floor(Math.random() * 9000))})`;
    check(t, { chain: [], commitMessage: `Ship the release${suffix}\n` });
  });

  test('a signature appended to the message is read with it', (t) => {
    const signature = `-----BEGIN PGP SIGNATURE-----\n\n${PRIVATE_WORD}\n-----END PGP SIGNATURE-----\n`;
    check(t, { chain: [rawTag({ message: `Release one\n${signature}` })] });
  });
});

describe('tagger', () => {
  test('a tagger address outside the noreply rule blocks', (t) => {
    const outside = { name: TESS.name, email: 'tess@example.com' };
    check(t, { chain: [porcelainTag({ tagger: outside })] });
  });
  test('twin: a clean annotated tag made by git tag -a passes', (t) => {
    check(t, { chain: [porcelainTag()] });
  });

  test("GitHub's service address as tagger passes", (t) => {
    check(t, {
      chain: [porcelainTag({ tagger: { name: 'GitHub', email: 'noreply@github.com' } })],
    });
  });
  test('twin: a near miss of the service address blocks', (t) => {
    check(t, {
      chain: [porcelainTag({ tagger: { name: 'GitHub', email: 'no-reply@github.com' } })],
    });
  });

  test('a tag object without a tagger line blocks', (t) => {
    check(t, { chain: [rawTag({ tagger: null })] });
  });
  test('a tagger line without seconds and zone blocks, even with a noreply address', (t) => {
    check(t, { chain: [rawTag({ tagger: `tagger ${TESS.name} <${TESS.email}>` })] });
  });
  test('a malformed tagger line is scanned whole', (t) => {
    check(t, { chain: [rawTag({ tagger: `tagger ${PRIVATE_WORD} Tagger <${TESS.email}>` })] });
  });
  test('a malformed tagger line of the own identity gets the whole list', (t) => {
    const line = `tagger ${OWN_PRIVATE.name} <${OWN_PRIVATE.email}>`;
    check(t, { chain: [rawTag({ tagger: line })], own: OWN_PRIVATE });
  });
  test('a tagger line not directly after the tag header fails the rule and is a further header', (t) => {
    const elsewhere = taggerLine({ name: `${PRIVATE_WORD} Tagger`, email: TESS.email });
    check(t, { chain: [rawTag({ tagger: null, extra: ['x-note plain', elsewhere] })] });
  });
  test('noreply and service addresses in other case pass (nested, one each)', (t) => {
    const service = taggerLine({ name: 'GitHub', email: 'NoReply@GitHub.com' });
    const user = taggerLine({ name: TESS.name, email: '2+Tess@Users.NoReply.GitHub.com' });
    check(t, {
      chain: [rawTag({ type: 'tag', name: 'outer', tagger: service }), rawTag({ tagger: user })],
    });
  });
  test('a private word in another tagger address hits that address', (t) => {
    const tagger = { name: TESS.name, email: noreply(3, PRIVATE_WORD) };
    check(t, { chain: [rawTag({ tagger: taggerLine(tagger) })] });
  });
  test('twin of the raw cases: the well-formed raw tag passes', (t) => {
    check(t, { chain: [rawTag()] });
  });
});

describe('own identity of the tagger', () => {
  test('own name with own address passes (git tag -a with the configured identity)', (t) => {
    check(t, {
      chain: [porcelainTag({ tagger: OWN_PRIVATE, fromConfig: true })],
      own: OWN_PRIVATE,
    });
  });
  test('own address compared without case: own name with own address passes', (t) => {
    check(t, {
      chain: [porcelainTag({ tagger: OWN_PRIVATE })],
      own: { name: OWN_PRIVATE.name, email: noreply(1, PRIVATE_WORD.toUpperCase()) },
    });
  });
  test('own name with another address gets the whole list', (t) => {
    const tagger = { name: OWN_PRIVATE.name, email: noreply(2, 'other') };
    check(t, { chain: [porcelainTag({ tagger })], own: OWN_PRIVATE });
  });
  test('another name with the own address gets the whole list, the address does not', (t) => {
    const tagger = { name: `${PRIVATE_WORD} other`, email: OWN_PRIVATE.email };
    check(t, { chain: [porcelainTag({ tagger })], own: OWN_PRIVATE });
  });
  test('a configured name with a trailing space is another name than the one Git writes', (t) => {
    // Git trims the space when it writes the tagger; the stored name keeps it.
    const own = { name: `${OWN_PRIVATE.name} `, email: OWN_PRIVATE.email };
    check(t, { chain: [rawTag({ tagger: taggerLine(OWN_PRIVATE) })], own });
  });
  test('a stored name that is not exact UTF-8 names no own identity', (t) => {
    // The stored name ends in a byte that is no UTF-8; the tagger name ends in the replacement
    // character a lossy decoding would make of it.
    const tagger = { name: `${OWN_PRIVATE.name}\u{fffd}`, email: OWN_PRIVATE.email };
    check(t, {
      chain: [rawTag({ tagger: taggerLine(tagger) })],
      own: OWN_PRIVATE,
      ownNameBytes: Buffer.concat([Buffer.from(OWN_PRIVATE.name), Buffer.from([0xff])]),
    });
  });
  test('twin: the stored name in exact UTF-8 with the replacement character names itself', (t) => {
    const own = { name: `${OWN_PRIVATE.name}\u{fffd}`, email: OWN_PRIVATE.email };
    check(t, { chain: [rawTag({ tagger: taggerLine(own) })], own });
  });
  test('a name that equals user.name only without case is another name', (t) => {
    const tagger = { name: `${PRIVATE_WORD} Tester`, email: OWN_PRIVATE.email };
    check(t, { chain: [porcelainTag({ tagger })], own: OWN_PRIVATE });
  });
});

describe('tag name and further headers', () => {
  test('a private word in the tag header under a clean ref name blocks', (t) => {
    check(t, { chain: [rawTag({ name: `${PRIVATE_WORD}-v1` })] });
  });
  test('twin: the split word in the tag header passes', (t) => {
    check(t, { chain: [rawTag({ name: `${HYPHEN_WORD}-v1` })] });
  });
  test('a private word in a further header blocks', (t) => {
    check(t, { chain: [rawTag({ extra: [`x-note ${PRIVATE_WORD}`] })] });
  });
  test('twin: the split word in a further header passes', (t) => {
    check(t, { chain: [rawTag({ extra: [`x-note ${SPLIT_WORD}`] })] });
  });
});

describe('nested tags', () => {
  const outer = porcelainTag({ type: 'tag', name: 'outer', message: 'Outer release\n' });
  test('a private word only in the inner message blocks', (t) => {
    check(t, {
      chain: [outer, porcelainTag({ name: 'inner', message: `Inner ${PRIVATE_WORD}\n` })],
    });
  });
  test('a tagger address outside the rule only in the inner tag blocks', (t) => {
    const tagger = { name: TESS.name, email: 'tess@example.com' };
    check(t, { chain: [outer, porcelainTag({ name: 'inner', tagger })] });
  });
  test('twin: a clean nested tag passes', (t) => {
    check(t, { chain: [outer, porcelainTag({ name: 'inner' })] });
  });
  test('three levels: a private word in the innermost message blocks', (t) => {
    check(t, {
      chain: [
        rawTag({ type: 'tag', name: 'top' }),
        rawTag({ type: 'tag', name: 'middle' }),
        rawTag({ name: 'bottom', message: `Bottom ${PRIVATE_WORD}\n` }),
      ],
    });
  });
});

// Each broken tag carries the private word in its message: "its text is not read".
describe('form of the tag object: object-not-commit comes first', () => {
  const unread = `Release ${PRIVATE_WORD}\n`;
  test('headers object, tag, type: refused, text unread', (t) => {
    const swapped = rawTag({ message: unread });
    const [object = '', type = '', name = '', ...rest] = swapped.headers;
    check(t, { chain: [{ ...swapped, headers: [object, name, type, ...rest] }], refFile: true });
  });
  test('a type header tree on a commit: refused, text unread', (t) => {
    check(t, { chain: [rawTag({ type: 'tree', message: unread })] });
  });
  test('a type header commit on a tag: refused, text unread', (t) => {
    const outer = rawTag({ type: 'commit', name: 'outer', message: unread });
    check(t, { chain: [outer, rawTag({ name: 'inner' })] });
  });
});

describe('destination already holds the tag object', () => {
  test('a held tag with a private word, pushed under a new name, blocks', (t) => {
    check(t, {
      chain: [rawTag({ message: `Release ${PRIVATE_WORD}\n` })],
      destinationHolds: true,
    });
  });
  test('twin: a held clean tag pushed under a new name passes', (t) => {
    check(t, { chain: [rawTag()], destinationHolds: true });
  });
});

describe('annotated tag on a branch', () => {
  test('a private word in the message blocks', (t) => {
    check(t, { chain: [rawTag({ message: `Release ${PRIVATE_WORD}\n` })], toBranch: true });
  });
  test('twin: a clean annotated tag passes the hook', (t) => {
    check(t, { chain: [rawTag()], toBranch: true });
  });
});

describe('lightweight tag', () => {
  test('a clean commit passes', (t) => {
    check(t, { chain: [] });
  });
  test('a private word in the commit message blocks as a commit place', (t) => {
    check(t, { chain: [], commitMessage: `Second ${PRIVATE_WORD}\n` });
  });
});
