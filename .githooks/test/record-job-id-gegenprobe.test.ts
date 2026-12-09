// Counter-test of the job.id exemption from the UUID class Z12 in the pre-push hook. The oracle is
// written from the M7.2c design note and the README (Record refs) alone; every case is a real push
// of a hand-made commit to a bare remote below a sandbox.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  canonicalGovernanceText,
  parseGovernanceRecord,
} from '../../packages/schema/src/governance.ts';
import { createSandbox, HOOKS_FOLDER, type GitOptions, type Sandbox } from './sandbox.ts';

const VERDICTS = 'refs/temrax/verdicts';
const RESULTS = 'refs/temrax/results';
const CHOICES = 'refs/temrax/choices';
const CONTRACTS = 'refs/temrax/contracts';
const BRANCH = 'refs/heads/records';

const STORE_MESSAGES: ReadonlyMap<string, string> = new Map([
  [VERDICTS, 'temrax verdict'],
  [RESULTS, 'temrax role-result'],
  [CHOICES, 'temrax contract-choice'],
  [CONTRACTS, 'temrax contract revision'],
]);

type RecordKind = 'verdict' | 'role-result';

// Only these two stores take the exemption, each for its own record kind.
const EXEMPT_STORES: ReadonlyMap<string, RecordKind> = new Map([
  [VERDICTS, 'verdict'],
  [RESULTS, 'role-result'],
]);

const VERIFY_NAME = 'Temrax verify';
const VERIFY_ADDRESS = 'verify@temrax.invalid';
const CHECKED_CLASSES = ['Z12', 'Z3'];

// ---------------------------------------------------------------------------------------------
// Oracle

interface Span {
  readonly start: number;
  readonly end: number;
}

interface RuleMatch extends Span {
  readonly ruleClass: string;
  readonly line: number;
}

/** What the oracle sees of one pushed blob. */
interface BlobView {
  /** Exact UTF-8, read as the record kind of the ref's store, and equal to its canonical text. */
  readonly exactRecord: boolean;
  /** Where the value of job.id stands in the text, for an exact record. */
  readonly jobIdSpan: Span | null;
  readonly contentMatches: readonly RuleMatch[];
  readonly nameMatches: readonly RuleMatch[];
}

interface PushView {
  readonly ref: string;
  readonly message: string;
  readonly blobs: readonly BlobView[];
}

/** The rule classes that block the push; an empty list means it passes. */
function oracle(push: PushView): string[] {
  // Exempt only on refs/temrax/verdicts and refs/temrax/results; choices, contracts, branches and
  // tags are checked as before.
  const exemptStore = EXEMPT_STORES.has(push.ref) && STORE_MESSAGES.get(push.ref) === push.message;
  const hits = new Set<string>();
  for (const blob of push.blobs) {
    // The file name is checked as before.
    for (const match of blob.nameMatches) hits.add(match.ruleClass);
    for (const match of blob.contentMatches) {
      if (!(exemptStore && isExempt(blob, match))) hits.add(match.ruleClass);
    }
  }
  return [...hits].sort();
}

// "a match of rule class Z12, on line 1, whose start and end lie inside the value span, is not a
// hit"; a blob that is not exactly such a record takes no exemption.
function isExempt(blob: BlobView, match: RuleMatch): boolean {
  const span = blob.jobIdSpan;
  if (!blob.exactRecord || span === null || match.ruleClass !== 'Z12' || match.line !== 1) {
    return false;
  }
  return match.start >= span.start && match.end <= span.end;
}

// ---------------------------------------------------------------------------------------------
// Oracle input: rules, matches, exact reading, the job.id span

interface Rule {
  readonly ruleClass: string;
  readonly regex: RegExp;
}

/** A list line `<class> <flags> <pattern>`; flag `i` is case-insensitive. */
function parseRule(line: string): Rule {
  const parts = /^(\S+) (\S+) (.+)$/.exec(line);
  assert.ok(parts, `rule line: ${line}`);
  const [, ruleClass = '', flags = '', pattern = ''] = parts;
  return { ruleClass, regex: new RegExp(pattern, flags === 'i' ? 'gi' : 'g') };
}

const GENERAL_Z12: readonly Rule[] = readFileSync(
  path.join(HOOKS_FOLDER, 'lists', 'general.txt'),
  'utf8',
)
  .split(/\r?\n/)
  .filter((line) => line.startsWith('Z12 '))
  .map(parseRule);

/** Every match of the rules, per line, at offsets into the whole text. */
function matchesIn(text: string, rules: readonly Rule[]): RuleMatch[] {
  const found: RuleMatch[] = [];
  let offset = 0;
  text.split('\n').forEach((lineText, index) => {
    for (const rule of rules) {
      for (const match of lineText.matchAll(rule.regex)) {
        const start = offset + match.index;
        found.push({
          ruleClass: rule.ruleClass,
          line: index + 1,
          start,
          end: start + match[0].length,
        });
      }
    }
    offset += lineText.length + 1;
  });
  return found;
}

/** The job.id of a blob that is exactly a canonical record of the kind, else null. */
function exactRecordJobId(bytes: Buffer, kind: RecordKind): string | null {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
  try {
    const record = parseGovernanceRecord(text, kind);
    return canonicalGovernanceText(record) === text ? record.job.id : null;
  } catch {
    return null;
  }
}

// "in the canonical text "job":{"id":"<id>", occurs exactly once"; the span is where <id> stands.
function jobIdSpan(text: string, id: string): Span {
  const head = '"job":{"id":"';
  const marker = `${head}${id}",`;
  const first = text.indexOf(marker);
  assert.ok(first >= 0 && text.indexOf(marker, first + 1) < 0, 'job.id stands exactly once');
  return { start: first + head.length, end: first + head.length + id.length };
}

function viewOf(scenario: Scenario): PushView {
  const kind = EXEMPT_STORES.get(scenario.ref);
  const rules = [...GENERAL_Z12, ...scenario.privateRules.map(parseRule)];
  const blobs = scenario.files.map((file): BlobView => {
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(file.bytes);
    const jobId = kind === undefined ? null : exactRecordJobId(file.bytes, kind);
    return {
      exactRecord: jobId !== null,
      jobIdSpan: jobId === null ? null : jobIdSpan(text, jobId),
      contentMatches: matchesIn(text, rules),
      nameMatches: matchesIn(file.name, rules),
    };
  });
  return { ref: scenario.ref, message: scenario.message, blobs };
}

// ---------------------------------------------------------------------------------------------
// Records and texts

interface Author {
  kind: string;
  family: string;
  model: string;
}

interface Omission {
  item: string;
  reason: string;
}

interface ReviewDoc {
  [key: string]: unknown;
  binding: {
    [key: string]: unknown;
    pullRequest: number;
    view: { sha256: string; paths: string[] };
    omissions: Omission[];
    authors: Author[];
  };
  profile: {
    [key: string]: unknown;
    used: { [key: string]: unknown; provider: string; family: string; model: string };
  };
  job: { id: string; result: string };
}

const FIXTURES = path.resolve(
  import.meta.dirname,
  '../../packages/schema/test/fixtures/governance-v1',
);
const PLAIN_JOB = 'toy-job.7';
const WRITER_MODEL = 'toy-model-2';

function authors(writerModel: string): Author[] {
  return [
    { kind: 'author', family: 'toyfam', model: 'toy-model-1' },
    { kind: 'writer', family: 'toyfam', model: writerModel },
  ];
}

/** A fixture record with neutral names, so only a case's own text can meet the search list. */
function review(fixture: string, jobId: string): ReviewDoc {
  const doc = JSON.parse(readFileSync(path.join(FIXTURES, fixture), 'utf8')) as ReviewDoc;
  doc.binding.omissions = [
    { item: 'base:packages/toy/held.txt', reason: 'excluded' },
    { item: 'candidate:packages/toy/held/', reason: 'redacted' },
  ];
  doc.binding.authors = authors(WRITER_MODEL);
  doc.profile.used = { ...doc.profile.used, provider: 'toyprov', family: 'otherfam' };
  doc.profile.used.model = 'other-model-3';
  doc.job = { ...doc.job, id: jobId };
  return doc;
}

const verdict = (jobId: string = PLAIN_JOB): ReviewDoc => review('verdict.json', jobId);
const roleResult = (jobId: string = PLAIN_JOB): ReviewDoc => review('role-result.json', jobId);

function withViewPath(doc: ReviewDoc, name: string): ReviewDoc {
  doc.binding.view.paths = [...doc.binding.view.paths, `packages/toy/${name}.ts`].sort();
  return doc;
}

function withOmission(doc: ReviewDoc, name: string): ReviewDoc {
  const added = { item: `candidate:packages/toy/${name}/`, reason: 'redacted' };
  doc.binding.omissions = [...doc.binding.omissions, added].sort((a, b) =>
    a.item < b.item ? -1 : a.item > b.item ? 1 : 0,
  );
  return doc;
}

function withWriterModel(doc: ReviewDoc, model: string): ReviewDoc {
  doc.binding.authors = authors(model);
  return doc;
}

function withPullRequest(doc: ReviewDoc, pullRequest: number): ReviewDoc {
  doc.binding.pullRequest = pullRequest;
  return doc;
}

/** JSON with every object's keys sorted by UTF-16 code units and no white space. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item: unknown) => canonical(item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const fields = value as Record<string, unknown>;
    const keys = Object.keys(fields).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(fields[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Canonical below the top level; the top-level keys stay in the fixture's order. */
function topKeysAsGiven(doc: ReviewDoc): string {
  const entries = Object.entries(doc).map(
    ([key, value]) => `${JSON.stringify(key)}:${canonical(value)}`,
  );
  return `{${entries.join(',')}}`;
}

function withSpace(text: string): string {
  const spaced = text.split('{"binding":{').join('{"binding": {');
  assert.notEqual(spaced, text);
  return spaced;
}

/** The first byte of the marker replaced by 0xFF, which is no UTF-8. */
function withBadByte(text: string, marker: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  const at = bytes.indexOf(marker);
  assert.ok(at >= 0);
  bytes[at] = 0xff;
  return bytes;
}

const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

// ---------------------------------------------------------------------------------------------
// Scenarios and cases

interface StoredFile {
  readonly name: string;
  readonly bytes: Buffer;
}

interface Scenario {
  readonly ref: string;
  readonly message: string;
  readonly files: readonly StoredFile[];
  /** Lines of the sandbox's private list. */
  readonly privateRules: readonly string[];
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const asBytes = (text: string | Buffer): Buffer =>
  typeof text === 'string' ? Buffer.from(text, 'utf8') : text;

/** A store commit: each blob named by the SHA-256 of its own bytes, the store's message. */
function store(ref: string, ...texts: readonly (string | Buffer)[]): Scenario {
  const message = STORE_MESSAGES.get(ref);
  assert.ok(message !== undefined);
  const files = texts.map(asBytes).map((bytes) => ({ name: sha256(bytes), bytes }));
  return { ref, message, files, privateRules: [] };
}

function branch(text: string): Scenario {
  const files = [{ name: 'record.json', bytes: asBytes(text) }];
  return { ref: BRANCH, message: 'Add a record file', files, privateRules: [] };
}

function withRules(scenario: Scenario, privateRules: readonly string[]): Scenario {
  return { ...scenario, privateRules };
}

interface Case {
  readonly id: string;
  /** The case that differs by one fault and has the other outcome. */
  readonly twin: string;
  /** The written expectation: the classes that block; none for a pass. */
  readonly expect: readonly string[];
  readonly title: string;
  readonly scenario: Scenario;
}

const PASS: readonly string[] = [];
const Z12: readonly string[] = ['Z12'];

function buildCases(): Case[] {
  const cases: Case[] = [];
  const add = (
    id: string,
    twin: string,
    expect: readonly string[],
    title: string,
    scenario: Scenario,
  ): void => {
    cases.push({ id, twin, expect, title, scenario });
  };

  {
    const uuid = randomUUID();
    add('V0', 'V0b', PASS, 'verdict without a UUID', store(VERDICTS, canonical(verdict())));
    add(
      'V0b',
      'V0',
      Z12,
      'verdict with a UUID only in a view path',
      store(VERDICTS, canonical(withViewPath(verdict(), uuid))),
    );
  }
  {
    const uuid = randomUUID();
    const other = randomUUID();
    const text = canonical(verdict(uuid));
    add('V1', 'V2', PASS, 'verdict, the UUID only in job.id', store(VERDICTS, text));
    add(
      'V2',
      'V1',
      Z12,
      'verdict, the same UUID also in a view path',
      store(VERDICTS, canonical(withViewPath(verdict(uuid), uuid))),
    );
    add(
      'V3',
      'V1',
      Z12,
      'verdict, the same UUID also in an omission item',
      store(VERDICTS, canonical(withOmission(verdict(uuid), uuid))),
    );
    add(
      'V4',
      'V1',
      Z12,
      'verdict, the same UUID also as an author model',
      store(VERDICTS, canonical(withWriterModel(verdict(uuid), uuid))),
    );
    add(
      'V5',
      'V1',
      Z12,
      'verdict, a second, different UUID in a view path',
      store(VERDICTS, canonical(withViewPath(verdict(uuid), other))),
    );
    add(
      'V6',
      'V1',
      Z12,
      'verdict with an extra top-level field',
      store(VERDICTS, canonical({ ...verdict(uuid), extra: 1 })),
    );
    add('V7', 'V1', Z12, 'verdict with a line end after it', store(VERDICTS, `${text}\n`));
    add('V8', 'V1', Z12, 'verdict with a space after a colon', store(VERDICTS, withSpace(text)));
    add(
      'V9',
      'V1',
      Z12,
      'verdict after a byte order mark',
      store(VERDICTS, BYTE_ORDER_MARK + text),
    );
    add(
      'V10',
      'V1',
      Z12,
      'verdict with top-level keys out of canonical order',
      store(VERDICTS, topKeysAsGiven(verdict(uuid))),
    );
    add(
      'V11',
      'R1',
      Z12,
      'a role result on the verdicts ref',
      store(VERDICTS, canonical(roleResult(uuid))),
    );
    add(
      'V12',
      'V1',
      Z12,
      'verdict with a byte that is no UTF-8 in an author model',
      store(VERDICTS, withBadByte(text, WRITER_MODEL)),
    );
    add(
      'C0',
      'C1',
      PASS,
      'verdict without a UUID on the choices ref',
      store(CHOICES, canonical(verdict())),
    );
    add('C1', 'V1', Z12, 'the V1 verdict on the choices ref', store(CHOICES, text));
    add(
      'K0',
      'K1',
      PASS,
      'verdict without a UUID on the contracts ref',
      store(CONTRACTS, canonical(verdict())),
    );
    add('K1', 'V1', Z12, 'the V1 verdict on the contracts ref', store(CONTRACTS, text));
    add('B0', 'B1', PASS, 'branch file: verdict without a UUID', branch(canonical(verdict())));
    add('B1', 'V1', Z12, 'branch file: the V1 verdict', branch(text));
  }
  {
    const uuid = randomUUID();
    const first = canonical(verdict(uuid));
    const second = canonical(withPullRequest(verdict(uuid), 8));
    add(
      'V13',
      'V14',
      PASS,
      'two verdicts in one tree, the same UUID only in each job.id',
      store(VERDICTS, first, second),
    );
    add(
      'V14',
      'V13',
      Z12,
      'two verdicts in one tree, the second with a line end',
      store(VERDICTS, first, `${second}\n`),
    );
    add(
      'V15',
      'V13',
      Z12,
      'two verdicts in one tree, the second with the UUID in a view path instead of job.id',
      store(VERDICTS, first, canonical(withViewPath(withPullRequest(verdict(), 8), uuid))),
    );
  }
  {
    const uuid = randomUUID().toUpperCase();
    const text = canonical(verdict(uuid));
    add('V16', 'V17', PASS, 'verdict, an upper-case UUID only in job.id', store(VERDICTS, text));
    add(
      'V17',
      'V16',
      Z12,
      'verdict, an upper-case UUID in job.id, a space after a colon',
      store(VERDICTS, withSpace(text)),
    );
  }
  {
    const text = canonical(verdict(`run.${randomUUID()}.a`));
    add('L1', 'L2', PASS, 'job.id longer than a UUID, the UUID inside it', store(VERDICTS, text));
    add(
      'L2',
      'L1',
      Z12,
      'job.id longer than a UUID, a line end after the verdict',
      store(VERDICTS, `${text}\n`),
    );
  }
  {
    const uuid = randomUUID();
    const other = randomUUID();
    add(
      'R1',
      'R2',
      PASS,
      'role result, the UUID only in job.id',
      store(RESULTS, canonical(roleResult(uuid))),
    );
    add(
      'R2',
      'R1',
      Z12,
      'role result, the same UUID also in an omission item',
      store(RESULTS, canonical(withOmission(roleResult(uuid), uuid))),
    );
    add(
      'R3',
      'R1',
      Z12,
      'role result, a second, different UUID as an author model',
      store(RESULTS, canonical(withWriterModel(roleResult(uuid), other))),
    );
    add(
      'R4',
      'R1',
      Z12,
      'role result with top-level keys out of canonical order',
      store(RESULTS, topKeysAsGiven(roleResult(uuid))),
    );
    add('R5', 'V1', Z12, 'a verdict on the results ref', store(RESULTS, canonical(verdict(uuid))));
  }
  {
    const uuid = randomUUID();
    const part = uuid.slice(9, 23);
    const rule = `Z12 i ${part}`;
    const text = canonical(verdict(uuid));
    add(
      'P1',
      'P2',
      PASS,
      'private Z12 rule on a part of the UUID, the UUID only in job.id',
      withRules(store(VERDICTS, text), [rule]),
    );
    add(
      'P2',
      'P1',
      Z12,
      'private Z12 rule on a part of the UUID, the UUID also in a view path',
      withRules(store(VERDICTS, canonical(withViewPath(verdict(uuid), uuid))), [rule]),
    );
    add(
      'P3',
      'P1',
      Z12,
      'private Z12 rule on a part of the UUID, that part alone in a view path',
      withRules(store(VERDICTS, canonical(withViewPath(verdict(uuid), part))), [rule]),
    );
    add(
      'P4',
      'P1',
      Z12,
      'private Z12 rule from the UUID tail over the closing quote of job.id',
      withRules(store(VERDICTS, text), [`Z12 i ${uuid.slice(24)}",`]),
    );
    add(
      'P5',
      'P1',
      Z12,
      'private Z12 rule from the opening quote of job.id into the UUID',
      withRules(store(VERDICTS, text), [`Z12 i "${uuid.slice(0, 8)}`]),
    );
    add(
      'P6',
      'P1',
      ['Z3'],
      'private rule of another class on a part of the UUID in job.id',
      withRules(store(VERDICTS, text), [`Z3 i ${part}`]),
    );
  }
  return cases;
}

const CASES: readonly Case[] = buildCases();

// ---------------------------------------------------------------------------------------------
// Real pushes

interface PushOutcome {
  readonly status: number | null;
  readonly stderr: string;
}

function run(sandbox: Sandbox, args: readonly string[], options?: GitOptions): string {
  const result = sandbox.git(args, options);
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function gitAsync(sandbox: Sandbox, args: readonly string[]): Promise<PushOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: sandbox.repository,
      env: sandbox.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.stdout.resume();
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stderr }));
  });
}

/** The commit by hand: blobs, one flat tree, the store identity for a record ref. */
function makeCommit(sandbox: Sandbox, scenario: Scenario): string {
  const entries = scenario.files.map((file, index) => {
    const source = path.join(sandbox.root, `blob-${index}`);
    writeFileSync(source, file.bytes);
    const blob = run(sandbox, ['hash-object', '-w', '--no-filters', source]);
    return `100644 blob ${blob}\t${file.name}\n`;
  });
  const tree = run(sandbox, ['mktree'], { input: entries.join('') });
  const env = STORE_MESSAGES.has(scenario.ref)
    ? {
        ...sandbox.env,
        GIT_AUTHOR_NAME: VERIFY_NAME,
        GIT_AUTHOR_EMAIL: VERIFY_ADDRESS,
        GIT_COMMITTER_NAME: VERIFY_NAME,
        GIT_COMMITTER_EMAIL: VERIFY_ADDRESS,
      }
    : sandbox.env;
  return run(sandbox, ['commit-tree', tree], { input: `${scenario.message}\n`, env });
}

async function push(scenario: Scenario): Promise<PushOutcome> {
  const sandbox = createSandbox();
  try {
    run(sandbox, ['config', 'core.hooksPath', HOOKS_FOLDER]);
    const remote = path.join(sandbox.root, 'remote.git');
    run(sandbox, ['init', '-q', '--bare', remote]);
    if (scenario.privateRules.length > 0) {
      const folder = path.join(sandbox.root, 'private-list');
      mkdirSync(folder);
      const file = path.join(folder, 'private.txt');
      writeFileSync(file, `# counter-test private list\n${scenario.privateRules.join('\n')}\n`);
      run(sandbox, ['config', 'temrax.privateCheck', file]);
    }
    const commit = makeCommit(sandbox, scenario);
    return await gitAsync(sandbox, ['push', remote, `${commit}:${scenario.ref}`]);
  } finally {
    sandbox.dispose();
  }
}

const label = (classes: readonly string[]): string =>
  classes.length === 0 ? 'pass' : `blocked by ${classes.join(', ')}`;

describe('job.id exemption from Z12: the case table', () => {
  test('every case has a twin with the other outcome', () => {
    assert.ok(CASES.length >= 16);
    for (const each of CASES) {
      const twin = CASES.find((other) => other.id === each.twin);
      assert.ok(twin, `${each.id}: twin ${each.twin} missing`);
      assert.notDeepEqual(twin.expect, each.expect, `${each.id} and ${twin.id}`);
    }
  });

  test('the oracle gives every case its written expectation', () => {
    for (const each of CASES) {
      assert.deepEqual(oracle(viewOf(each.scenario)), each.expect, each.id);
    }
  });
});

describe('job.id exemption from Z12: real pushes', { concurrency: 4 }, () => {
  for (const each of CASES) {
    test(`${each.id}: ${each.title}`, async () => {
      const expected = oracle(viewOf(each.scenario));
      const outcome = await push(each.scenario);
      const shown = `${each.id}: oracle ${label(expected)}; push exit ${outcome.status}\n${outcome.stderr}`;
      assert.ok(!outcome.stderr.includes('record-commit-form'), shown);
      if (expected.length === 0) {
        assert.equal(outcome.status, 0, shown);
        return;
      }
      assert.notEqual(outcome.status, 0, shown);
      for (const ruleClass of CHECKED_CLASSES) {
        const named = outcome.stderr.includes(`[${ruleClass}]`);
        assert.equal(named, expected.includes(ruleClass), shown);
      }
    });
  }
});
