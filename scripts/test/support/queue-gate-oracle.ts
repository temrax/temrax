// The oracle of the queue gate wrapper, version 1, for the counter-test. It is written from the
// exact decision tables of the M7.1 design note alone (subject in queue mode and in pull request
// mode, would-run parts 1 to 3, pin, decision) and does not read the wrapper. Where the note's
// text leaves room, the chosen reading is marked "Reading:" next to the code or the scenario that
// depends on it.

/** A file at a commit: its UTF-8 text, or null when the commit has no such file. */
export type Files = Readonly<Record<string, string | null>>;

/** Node's syntax check rejects exactly the files whose text contains this marker. */
export const SYNTAX_ERROR: string = '@@syntax-error@@';

export type Rules =
  | {
      readonly kind: 'read';
      readonly entries: readonly {
        readonly repositoryId: number;
        readonly path: string;
        readonly ref: string;
        readonly sha: string | null;
      }[];
    }
  | { readonly kind: 'unreadable' };

export interface SubjectScenario {
  readonly name: string;
  readonly mode: 'queue' | 'pull_request';
  readonly eventName: string;
  readonly repository: string; // owner/name
  readonly repositoryId: string; // the numeric ID as text, as the run's environment gives it
  readonly workflowRef: string;
  readonly workflowSha: string; // S
  readonly sha: string; // X
  /** Queue mode only: the merge group of the event file. */
  readonly group?: { readonly baseRef: string; readonly baseSha: string; readonly headSha: string };
  /** Pull request mode only: the base branch name of the pull request. */
  readonly pullRequestBase?: string;
  readonly rules: Rules;
  /** The parents of `sha` (queue mode). */
  readonly parents: readonly string[];
  /**
   * Pull request mode, branch pin: whether `workflowSha` is the tip of origin/main or an ancestor
   * of it.
   */
  readonly workflowShaOnMain: boolean;
}

export interface WouldRunScenario {
  readonly name: string;
  /** The running launcher's entry path (as its workflow step names it). */
  readonly launcher: string;
  /** Files at S, the commit of the running wrapper. */
  readonly source: Files;
  /** Files at X, the commit under test. */
  readonly subject: Files;
  /** What origin's tag of the pin record names: a commit, null for no such tag, or 'unreadable'. */
  readonly tag: string | null | 'unreadable';
  /** Whether the shadow's repository-workflow run on merge_group with head S succeeded. */
  readonly shadowRunGreen: boolean;
}

export interface PinScenario {
  readonly name: string;
  /** The pin record's text at S, or null when absent. */
  readonly pinRecord: string | null;
  /** What origin's tag names (as above). */
  readonly tag: string | null | 'unreadable';
}

export interface DecisionScenario {
  readonly name: string;
  readonly stage: 'observing' | 'required';
  readonly subject: readonly string[];
  readonly pin: readonly string[];
  readonly wouldRun: readonly string[];
}

// ---------------------------------------------------------------------------------------------
// Constants of the note
// ---------------------------------------------------------------------------------------------

const REQUIRED_PATH = '.github/workflows/queue-gate.yml';
const SHADOW_PATH = '.github/workflows/queue-gate-shadow.yml';
const PIN_PATH = 'temrax.pin.json';
const CONFIG_PATH = 'temrax.config.json';
const MAIN_REF = 'refs/heads/main';
/** A workflow file begins with exactly this line; the rest is the workflow as exact JSON. */
const WORKFLOW_PREFIX = '# prettier-ignore\n';
// Reading: "N = 1-9, then up to three digits" is a first digit 1 to 9 followed by up to three
// more digits. No scenario uses a version of four or more digits, so the other reading (up to
// three digits in all) gives the same results here.
const LAUNCHER_RUN = /^node (scripts\/queue-gate\/v[1-9][0-9]{0,3}\/main\.ts)$/;
// Reading: owner, repository and each path segment are non-empty and hold no slash, at sign or
// white space; the scenarios use only plain names.
const PINNED_USES = /^[^\s/@]+\/[^\s/@]+(?:\/[^\s/@]+)*@[0-9a-f]{40}$/;
const PIN_TAG = /^pin-[1-9][0-9]{0,5}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const NODE_SPEC = /^node:[a-z_/]+$/;
const SIBLING_SPEC = /^\.\/([A-Za-z0-9_-]+)\.ts$/;
// Reading: the note names a record's stage ("Stufe") without its key; the key `stage` is taken.
const STAGE_KEY = 'stage';
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

// ---------------------------------------------------------------------------------------------
// Subject
// ---------------------------------------------------------------------------------------------

interface Binding {
  readonly ref: string;
  readonly sha: string | null;
}

/** Check 2 up to the binding; null when the check ends (`source_unbound`, `source_ambiguous`). */
function bindSource(scenario: SubjectScenario, reasons: Set<string>): Binding | null {
  if (scenario.rules.kind === 'unreadable') {
    reasons.add('rules_unreadable');
    return { ref: MAIN_REF, sha: null };
  }
  const own = scenario.rules.entries.filter(
    (entry) => String(entry.repositoryId) === scenario.repositoryId && entry.path === REQUIRED_PATH,
  );
  const only = own.length === 1 ? own[0] : undefined;
  if (only === undefined) {
    reasons.add(own.length === 0 ? 'source_unbound' : 'source_ambiguous');
    return null;
  }
  return { ref: only.ref, sha: only.sha };
}

function boundWorkflowRef(scenario: SubjectScenario, binding: Binding): string {
  return scenario.repository + '/' + REQUIRED_PATH + '@' + binding.ref;
}

/** The reason codes the specification demands, as a set (order does not matter, no duplicates). */
export function expectedSubject(scenario: SubjectScenario): readonly string[] {
  const reasons = new Set<string>();
  if (scenario.mode === 'queue') {
    const group = scenario.group;
    if (group === undefined) {
      throw new Error(scenario.name + ': a queue mode scenario needs a merge group');
    }
    // 1. The event.
    if (scenario.eventName !== 'merge_group' || group.baseRef !== MAIN_REF) {
      reasons.add('subject_event');
    }
    // 2. The source; an unbound sha falls back to B.
    const binding = bindSource(scenario, reasons);
    if (binding !== null) {
      if (scenario.workflowRef !== boundWorkflowRef(scenario, binding)) reasons.add('source_ref');
      if (scenario.workflowSha !== (binding.sha ?? group.baseSha)) reasons.add('source_sha');
    }
    // 3. The head.
    if (scenario.sha !== group.headSha) reasons.add('subject_head');
    // 4. The parents: exactly [B].
    if (scenario.parents.length !== 1 || scenario.parents[0] !== group.baseSha) {
      reasons.add('subject_parents');
    }
    return [...reasons];
  }
  if (scenario.eventName !== 'pull_request') reasons.add('subject_event');
  if (scenario.pullRequestBase !== 'main') reasons.add('subject_base');
  // Reading: "check 2 as above, only the sha rule: ..." keeps every other part of check 2
  // (`rules_unreadable` with its fallback binding, `source_unbound`, `source_ambiguous`,
  // `source_ref`) and replaces only the sha rule.
  const binding = bindSource(scenario, reasons);
  if (binding !== null) {
    if (scenario.workflowRef !== boundWorkflowRef(scenario, binding)) reasons.add('source_ref');
    const shaHolds =
      binding.sha !== null ? scenario.workflowSha === binding.sha : scenario.workflowShaOnMain;
    if (!shaHolds) reasons.add('source_sha');
  }
  return [...reasons];
}

// ---------------------------------------------------------------------------------------------
// Exact JSON
// ---------------------------------------------------------------------------------------------

type Json = null | boolean | number | string | readonly Json[] | JsonObject;
interface JsonObject {
  readonly [key: string]: Json;
}

class InexactJson extends Error {}

interface Cursor {
  readonly text: string;
  at: number;
}

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ['\\', '\\'],
  ['/', '/'],
  ['b', String.fromCharCode(8)],
  ['f', String.fromCharCode(12)],
  ['n', String.fromCharCode(10)],
  ['r', String.fromCharCode(13)],
  ['t', String.fromCharCode(9)],
]);
const NUMBER_TOKEN = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

/**
 * Reads `text` as exact JSON (RFC 8259): no duplicate key, no key `__proto__`, `constructor` or
 * `prototype` at any depth, and only numbers that read exactly. Null when the text is not exact.
 */
function readExactJson(text: string): { readonly value: Json } | null {
  const cursor: Cursor = { text, at: 0 };
  try {
    skipSpace(cursor);
    const value = readValue(cursor);
    skipSpace(cursor);
    return cursor.at === text.length ? { value } : null;
  } catch (error) {
    if (error instanceof InexactJson) return null;
    throw error;
  }
}

function fail(): never {
  throw new InexactJson('not exact JSON');
}

function skipSpace(cursor: Cursor): void {
  while (cursor.at < cursor.text.length && ' \t\n\r'.includes(cursor.text.charAt(cursor.at))) {
    cursor.at += 1;
  }
}

function expectChar(cursor: Cursor, char: string): void {
  if (cursor.text.charAt(cursor.at) !== char) fail();
  cursor.at += 1;
}

function readValue(cursor: Cursor): Json {
  const char = cursor.text.charAt(cursor.at);
  if (char === '{') return readObject(cursor);
  if (char === '[') return readList(cursor);
  if (char === '"') return readString(cursor);
  if (char === 't') return readWord(cursor, 'true', true);
  if (char === 'f') return readWord(cursor, 'false', false);
  if (char === 'n') return readWord(cursor, 'null', null);
  return readNumber(cursor);
}

function readWord(cursor: Cursor, word: string, value: Json): Json {
  if (!cursor.text.startsWith(word, cursor.at)) fail();
  cursor.at += word.length;
  return value;
}

function readObject(cursor: Cursor): JsonObject {
  expectChar(cursor, '{');
  const object: Record<string, Json> = {};
  const keys = new Set<string>();
  skipSpace(cursor);
  if (cursor.text.charAt(cursor.at) === '}') {
    cursor.at += 1;
    return object;
  }
  for (;;) {
    skipSpace(cursor);
    if (cursor.text.charAt(cursor.at) !== '"') fail();
    const key = readString(cursor);
    if (keys.has(key) || FORBIDDEN_KEYS.has(key)) fail();
    keys.add(key);
    skipSpace(cursor);
    expectChar(cursor, ':');
    skipSpace(cursor);
    object[key] = readValue(cursor);
    skipSpace(cursor);
    if (cursor.text.charAt(cursor.at) === '}') {
      cursor.at += 1;
      return object;
    }
    expectChar(cursor, ',');
  }
}

function readList(cursor: Cursor): readonly Json[] {
  expectChar(cursor, '[');
  const list: Json[] = [];
  skipSpace(cursor);
  if (cursor.text.charAt(cursor.at) === ']') {
    cursor.at += 1;
    return list;
  }
  for (;;) {
    skipSpace(cursor);
    list.push(readValue(cursor));
    skipSpace(cursor);
    if (cursor.text.charAt(cursor.at) === ']') {
      cursor.at += 1;
      return list;
    }
    expectChar(cursor, ',');
  }
}

function readString(cursor: Cursor): string {
  expectChar(cursor, '"');
  let value = '';
  for (;;) {
    if (cursor.at >= cursor.text.length) fail();
    const char = cursor.text.charAt(cursor.at);
    cursor.at += 1;
    if (char === '"') return value;
    if (char.charCodeAt(0) < 0x20) fail();
    if (char !== '\\') {
      value += char;
      continue;
    }
    const escape = cursor.text.charAt(cursor.at);
    cursor.at += 1;
    if (escape === 'u') {
      const digits = cursor.text.slice(cursor.at, cursor.at + 4);
      if (!/^[0-9a-fA-F]{4}$/.test(digits)) fail();
      value += String.fromCharCode(Number.parseInt(digits, 16));
      cursor.at += 4;
      continue;
    }
    const decoded = ESCAPES.get(escape);
    if (decoded === undefined) fail();
    value += decoded;
  }
}

function readNumber(cursor: Cursor): number {
  NUMBER_TOKEN.lastIndex = cursor.at;
  const token = NUMBER_TOKEN.exec(cursor.text)?.[0] ?? '';
  if (token === '') fail();
  cursor.at += token.length;
  const value = Number(token);
  // Reading: a number "reads exactly" when writing its value back gives the same text. The
  // scenarios use only 10 (exact under every reading) and 9007199254740993 (exact under none).
  if (String(value) !== token) fail();
  return value;
}

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isList(value: Json | undefined): value is readonly Json[] {
  return Array.isArray(value);
}

function field(object: JsonObject, key: string): Json | undefined {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

// ---------------------------------------------------------------------------------------------
// Would-run
// ---------------------------------------------------------------------------------------------

function fileAt(files: Files, path: string): string | null {
  return Object.hasOwn(files, path) ? (files[path] ?? null) : null;
}

/** "Equal": both absent, or both present with the same bytes. */
function sameFile(source: Files, subject: Files, path: string): boolean {
  return fileAt(source, path) === fileAt(subject, path);
}

/** A readable workflow: begins with exactly the comment line, the rest exact JSON, an object. */
function readWorkflow(text: string): JsonObject | null {
  if (!text.startsWith(WORKFLOW_PREFIX)) return null;
  const read = readExactJson(text.slice(WORKFLOW_PREFIX.length));
  return read !== null && isObject(read.value) ? read.value : null;
}

interface WorkflowCheck {
  readonly reasons: readonly string[];
  /** The launcher's path when exactly one step starts a launcher, else null. */
  readonly launcher: string | null;
}

function checkWorkflow(text: string): WorkflowCheck {
  const workflow = readWorkflow(text);
  if (workflow === null) return { reasons: ['workflow_unreadable'], launcher: null };
  const reasons: string[] = [];

  const on = field(workflow, 'on');
  if (!isObject(on) || !Object.hasOwn(on, 'pull_request') || !Object.hasOwn(on, 'merge_group')) {
    reasons.push('workflow_triggers');
  }

  const jobs = field(workflow, 'jobs');
  const jobIds = isObject(jobs) ? Object.keys(jobs) : [];
  const objectJobs: (readonly [string, JsonObject])[] = [];
  let jobsHold = jobIds.length > 0;
  if (isObject(jobs)) {
    for (const id of jobIds) {
      const job = field(jobs, id);
      if (!isObject(job)) {
        jobsHold = false;
        continue;
      }
      objectJobs.push([id, job]);
      if (!isRunsOn(field(job, 'runs-on'))) jobsHold = false;
      if (Object.hasOwn(job, 'uses')) jobsHold = false;
      if (!isStepList(field(job, 'steps'))) jobsHold = false;
    }
  }
  if (!jobsHold) reasons.push('workflow_jobs');

  if (!needsHold(objectJobs, jobIds)) reasons.push('workflow_needs');

  const steps = objectJobs.flatMap(([, job]) => {
    const list = field(job, 'steps');
    return isList(list) ? list.filter(isObject) : [];
  });
  const unpinned = steps.some(
    (step) => Object.hasOwn(step, 'uses') && !isPinnedUses(field(step, 'uses')),
  );
  if (unpinned) reasons.push('workflow_action_unpinned');

  const launchers = steps.flatMap((step) => {
    const run = field(step, 'run');
    const match = typeof run === 'string' ? LAUNCHER_RUN.exec(run) : null;
    const path = match?.[1];
    return path === undefined ? [] : [path];
  });
  const launcher = launchers.length === 1 ? (launchers[0] ?? null) : null;
  if (launcher === null) reasons.push('workflow_launcher');
  return { reasons, launcher };
}

function isRunsOn(value: Json | undefined): boolean {
  if (typeof value === 'string') return value !== '';
  return (
    isList(value) &&
    value.length > 0 &&
    value.every((label) => typeof label === 'string' && label !== '')
  );
}

function isStepList(value: Json | undefined): boolean {
  return isList(value) && value.length > 0 && value.every(isObject);
}

function isPinnedUses(value: Json | undefined): boolean {
  return typeof value === 'string' && PINNED_USES.test(value);
}

function needsHold(
  objectJobs: readonly (readonly [string, JsonObject])[],
  jobIds: readonly string[],
): boolean {
  let hold = true;
  const edges = new Map<string, readonly string[]>();
  for (const [id, job] of objectJobs) {
    const needs = field(job, 'needs');
    let names: readonly string[] = [];
    if (typeof needs === 'string') {
      names = [needs];
    } else if (isList(needs) && needs.every((name): name is string => typeof name === 'string')) {
      names = needs;
    } else if (needs !== undefined) {
      hold = false;
    }
    if (names.some((name) => !jobIds.includes(name))) hold = false;
    edges.set(id, names);
  }
  return hold && !hasCycle(edges);
}

function hasCycle(edges: ReadonlyMap<string, readonly string[]>): boolean {
  const done = new Set<string>();
  const onPath = new Set<string>();
  const visit = (id: string): boolean => {
    if (onPath.has(id)) return true;
    if (done.has(id)) return false;
    onPath.add(id);
    for (const next of edges.get(id) ?? []) {
      if (visit(next)) return true;
    }
    onPath.delete(id);
    done.add(id);
    return false;
  };
  return [...edges.keys()].some((id) => visit(id));
}

interface LauncherGraph {
  readonly reasons: ReadonlySet<string>;
  /** The files of the graph that the commit holds, in visiting order. */
  readonly present: readonly string[];
}

/** The launcher graph from `entry` over `files`, breadth first, each file once. */
function launcherGraph(entry: string, files: Files, withSyntax: boolean): LauncherGraph {
  const reasons = new Set<string>();
  const present: string[] = [];
  const queue: string[] = [entry];
  const seen = new Set<string>(queue);
  for (let index = 0; index < queue.length; index += 1) {
    const path = queue[index];
    if (path === undefined) continue;
    const text = fileAt(files, path);
    if (text === null) {
      reasons.add('launcher_import_unresolved');
      continue;
    }
    present.push(path);
    // Reading: the clauses form a chain; a file that fails the syntax predicate gives
    // `launcher_syntax` and no imports. No scenario has a syntax failure whose imports matter.
    if (withSyntax && text.includes(SYNTAX_ERROR)) {
      reasons.add('launcher_syntax');
      continue;
    }
    if (/import\s*\(/.test(text) || /require\s*\(/.test(text) || /\bcreateRequire\b/.test(text)) {
      reasons.add('launcher_import_form');
      continue;
    }
    const imports = readImports(text);
    if (imports.malformed) reasons.add('launcher_import_form');
    for (const spec of imports.specs) {
      if (NODE_SPEC.test(spec)) continue;
      const name = SIBLING_SPEC.exec(spec)?.[1];
      if (name === undefined) {
        reasons.add('launcher_import_form');
        continue;
      }
      const sibling = path.slice(0, path.lastIndexOf('/') + 1) + name + '.ts';
      if (!seen.has(sibling)) {
        seen.add(sibling);
        queue.push(sibling);
      }
    }
  }
  return { reasons, present };
}

interface Imports {
  readonly specs: readonly string[];
  /** Whether a line that begins with the word `import` begins no import statement. */
  readonly malformed: boolean;
}

function readImports(text: string): Imports {
  const lines = text.split('\n');
  const specs: string[] = [];
  let malformed = false;
  lines.forEach((line, index) => {
    const statement = /^(?:import|export)\s/.test(line) ? statementSpec(lines, index) : null;
    const bare = /^import '([^']*)';$/.exec(line)?.[1];
    if (statement !== null) {
      specs.push(statement);
    } else if (bare !== undefined) {
      specs.push(bare);
    } else if (/^import\b/.test(line)) {
      malformed = true;
    }
  });
  return { specs, malformed };
}

/** The spec of the import or export statement that begins at line `start`, or null. */
function statementSpec(lines: readonly string[], start: number): string | null {
  let statement = '';
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const semicolon = line.indexOf(';');
    if (semicolon === -1) {
      statement += line + '\n';
      continue;
    }
    // Reading: the statement runs to its first semicolon, which must close its line.
    if (semicolon !== line.length - 1) return null;
    statement += line;
    return /\sfrom\s+'([^']*)';$/.exec(statement)?.[1] ?? null;
  }
  return null;
}

/** Part 3 for one workflow file at X: its checks and, with a launcher, its graph at X. */
function addWorkflowReasons(text: string, subject: Files, reasons: Set<string>): void {
  const check = checkWorkflow(text);
  for (const reason of check.reasons) reasons.add(reason);
  if (check.launcher === null) return;
  for (const reason of launcherGraph(check.launcher, subject, true).reasons) reasons.add(reason);
}

/** Part 2: whether a changed required file is the switch to the shadow. */
function switchHolds(scenario: WouldRunScenario): boolean {
  const shadow = fileAt(scenario.source, SHADOW_PATH);
  if (shadow === null || fileAt(scenario.subject, REQUIRED_PATH) !== shadow) return false;
  // Reading: "readable with exactly one launcher" asks for the form and the launcher check only,
  // not for the other workflow checks.
  const launcher = checkWorkflow(shadow).launcher;
  if (launcher === null) return false;
  // Reading: "the graph of L2 at S without a reason" uses the syntax predicate (only part 1 says
  // it goes without); no scenario breaks the shadow's graph at S by its syntax alone.
  const graph = launcherGraph(launcher, scenario.source, true);
  if (graph.reasons.size > 0) return false;
  if (graph.present.some((path) => !sameFile(scenario.source, scenario.subject, path))) {
    return false;
  }
  return scenario.shadowRunGreen;
}

/** The pin record's commit when the record has the exact form, else null. */
function readPinRecord(text: string | null): string | null {
  if (text === null) return null;
  const record = readExactJson(text)?.value;
  if (!isObject(record)) return null;
  // Reading: "with exactly schemaVersion, tag and commit" admits no other key.
  if (Object.keys(record).sort().join(',') !== 'commit,schemaVersion,tag') return null;
  const tag = field(record, 'tag');
  const commit = field(record, 'commit');
  if (field(record, 'schemaVersion') !== 1) return null;
  if (typeof tag !== 'string' || !PIN_TAG.test(tag)) return null;
  if (typeof commit !== 'string' || !COMMIT.test(commit)) return null;
  return commit;
}

function configReasons(text: string | null): readonly string[] {
  const config = text === null ? undefined : readExactJson(text)?.value;
  if (!isObject(config)) return ['config_unreadable'];
  if (!Object.hasOwn(config, 'delivery')) return [];
  const delivery = field(config, 'delivery');
  if (!isObject(delivery)) return ['config_stage_unreadable'];
  if (!Object.hasOwn(delivery, 'stages')) return [];
  const stages = field(delivery, 'stages');
  if (!isList(stages) || !stages.every(isObject)) return ['config_stage_unreadable'];
  const last = stages.filter((record) => field(record, 'component') === 'queue-gate').at(-1);
  if (last === undefined) return [];
  // Reading: a last record without a stage has no stage observing or required; no scenario
  // depends on it.
  const stage = field(last, STAGE_KEY);
  return stage === 'observing' || stage === 'required' ? [] : ['config_stage_unreadable'];
}

export function expectedWouldRun(scenario: WouldRunScenario): readonly string[] {
  const { source, subject } = scenario;
  const reasons = new Set<string>();

  // Part 1: every present file of the running launcher's graph at S (no syntax predicate) is
  // equal at S and X.
  const running = launcherGraph(scenario.launcher, source, false);
  if (running.present.some((path) => !sameFile(source, subject, path))) {
    reasons.add('wrapper_changed');
  }

  // Part 2: a changed required file holds only as the switch to the shadow.
  if (!sameFile(source, subject, REQUIRED_PATH) && !switchHolds(scenario)) {
    reasons.add('required_file_changed');
  }

  // Part 3, on X: the required file, the shadow when present, the pin record, the configuration.
  const required = fileAt(subject, REQUIRED_PATH);
  if (required === null) reasons.add('required_file_missing');
  else addWorkflowReasons(required, subject, reasons);
  const shadow = fileAt(subject, SHADOW_PATH);
  if (shadow !== null) addWorkflowReasons(shadow, subject, reasons);
  const pinCommit = readPinRecord(fileAt(subject, PIN_PATH));
  if (pinCommit === null) reasons.add('pin_unreadable');
  else if (scenario.tag === 'unreadable') reasons.add('pin_tag_unreadable');
  else if (scenario.tag !== pinCommit) reasons.add('pin_tag_mismatch');
  for (const reason of configReasons(fileAt(subject, CONFIG_PATH))) reasons.add(reason);

  return [...reasons];
}

// ---------------------------------------------------------------------------------------------
// Pin and decision
// ---------------------------------------------------------------------------------------------

export function expectedPin(scenario: PinScenario): readonly string[] {
  const commit = readPinRecord(scenario.pinRecord);
  return [commit !== null && scenario.tag === commit ? 'pin_unsupported' : 'pin_unknown'];
}

export function expectedDecision(scenario: DecisionScenario): {
  readonly decision: 'would-pass' | 'would-block';
  readonly red: boolean;
} {
  const anyReason =
    scenario.subject.length > 0 || scenario.pin.length > 0 || scenario.wouldRun.length > 0;
  return {
    decision: anyReason ? 'would-block' : 'would-pass',
    red: scenario.wouldRun.length > 0 || (scenario.stage === 'required' && anyReason),
  };
}

// ---------------------------------------------------------------------------------------------
// Scenario helpers
// ---------------------------------------------------------------------------------------------

function hex(pair: string): string {
  if (!/^[0-9a-f]{2}$/.test(pair)) throw new Error('not a hex pair: ' + pair);
  return pair.repeat(20);
}

function replaceOnce(text: string, from: string, to: string): string {
  const first = text.indexOf(from);
  if (first === -1 || text.indexOf(from, first + 1) !== -1) {
    throw new Error('scenario text: must occur exactly once: ' + from);
  }
  return text.slice(0, first) + to + text.slice(first + from.length);
}

function jsonText(value: Json): string {
  return JSON.stringify(value, null, 2) + '\n';
}

function moduleText(...lines: readonly string[]): string {
  return lines.join('\n') + '\n';
}

type Fields = Readonly<Record<string, Json>>;

function omit(fields: Fields, key: string): Record<string, Json> {
  const copy: Record<string, Json> = { ...fields };
  delete copy[key];
  return copy;
}

// ---------------------------------------------------------------------------------------------
// Subject scenarios
// ---------------------------------------------------------------------------------------------

type RuleEntry = Extract<Rules, { readonly kind: 'read' }>['entries'][number];

const REPOSITORY = 'temrax/temrax';
const OWN_ID = 903117524;
const REPOSITORY_ID = String(OWN_ID);
const FOREIGN_ID = 903117525;
const BASE_SHA = hex('b1'); // B
const GROUP_HEAD = hex('c2'); // Q
const PINNED_SHA = hex('d3');
const OTHER_SHA = hex('e4');
const PR_MERGE = hex('f5'); // M
const PR_SOURCE = hex('a6'); // S in pull request mode
const PR_HEAD = hex('97');
const REPAIR_REF = 'refs/heads/queue-gate-repair';

function workflowRefAt(ref: string, path: string = REQUIRED_PATH, repo = REPOSITORY): string {
  return repo + '/' + path + '@' + ref;
}

const REF_AT_MAIN = workflowRefAt(MAIN_REF);
const REF_AT_REPAIR = workflowRefAt(REPAIR_REF);
const REF_AT_GROUP_BRANCH = workflowRefAt('refs/heads/gh-readonly-queue/main/pr-158-' + BASE_SHA);
const REF_AT_PULL_MERGE = workflowRefAt('refs/pull/158/merge');

const OWN_ENTRY: RuleEntry = {
  repositoryId: OWN_ID,
  path: REQUIRED_PATH,
  ref: MAIN_REF,
  sha: null,
};
const PINNED_ENTRY: RuleEntry = { ...OWN_ENTRY, sha: PINNED_SHA };
const REPAIR_ENTRY: RuleEntry = { ...OWN_ENTRY, ref: REPAIR_REF, sha: PINNED_SHA };
const FOREIGN_ID_ENTRY: RuleEntry = { ...OWN_ENTRY, repositoryId: FOREIGN_ID };
const OTHER_PATH_ENTRY: RuleEntry = { ...OWN_ENTRY, path: SHADOW_PATH };

function rulesOf(...entries: readonly RuleEntry[]): Rules {
  return { kind: 'read', entries };
}
const UNREADABLE_RULES: Rules = { kind: 'unreadable' };

const GROUP = { baseRef: MAIN_REF, baseSha: BASE_SHA, headSha: GROUP_HEAD };

const QUEUE: Omit<SubjectScenario, 'name'> = {
  mode: 'queue',
  eventName: 'merge_group',
  repository: REPOSITORY,
  repositoryId: REPOSITORY_ID,
  workflowRef: REF_AT_MAIN,
  workflowSha: BASE_SHA,
  sha: GROUP_HEAD,
  group: GROUP,
  rules: rulesOf(OWN_ENTRY),
  parents: [BASE_SHA],
  workflowShaOnMain: true,
};

const PULL: Omit<SubjectScenario, 'name'> = {
  mode: 'pull_request',
  eventName: 'pull_request',
  repository: REPOSITORY,
  repositoryId: REPOSITORY_ID,
  workflowRef: REF_AT_MAIN,
  workflowSha: PR_SOURCE,
  sha: PR_MERGE,
  pullRequestBase: 'main',
  rules: rulesOf(OWN_ENTRY),
  // A merge commit's parents; pull request mode checks no parents.
  parents: [PR_SOURCE, PR_HEAD],
  workflowShaOnMain: true,
};

function queueCase(name: string, change: Partial<SubjectScenario> = {}): SubjectScenario {
  return { ...QUEUE, ...change, name };
}

function pullCase(name: string, change: Partial<SubjectScenario> = {}): SubjectScenario {
  return { ...PULL, ...change, name };
}

export const subjectScenarios: readonly SubjectScenario[] = [
  // Queue mode. The first scenario is the permitted twin of every single-input refusal below
  // whose name does not list a twin of its own.
  queueCase('queue: bound to main (twin of event, ref, sha, head and parent refusals)'),
  queueCase('queue subject_event (event): refused, pull_request event', {
    eventName: 'pull_request',
  }),
  queueCase('queue subject_event (group branch): refused, group for another branch', {
    group: { ...GROUP, baseRef: 'refs/heads/release' },
  }),
  // Reading: the base ref is compared as the full ref name `refs/heads/main`.
  queueCase('queue subject_event (group branch): refused, short branch name', {
    group: { ...GROUP, baseRef: 'main' },
  }),
  queueCase('queue source_ref (group branch ref): refused', { workflowRef: REF_AT_GROUP_BRANCH }),
  queueCase('queue source_ref (other path): refused', {
    workflowRef: workflowRefAt(MAIN_REF, SHADOW_PATH),
  }),
  queueCase('queue source_ref (other repository): refused', {
    workflowRef: workflowRefAt(MAIN_REF, REQUIRED_PATH, 'other/temrax'),
  }),
  queueCase('queue source_sha (branch pin): refused, sha is not B', { workflowSha: OTHER_SHA }),
  queueCase('queue source_sha (pinned entry): refused, sha is B', {
    rules: rulesOf(PINNED_ENTRY),
  }),
  queueCase('queue source_sha (pinned entry): twin, sha is the entry sha', {
    rules: rulesOf(PINNED_ENTRY),
    workflowSha: PINNED_SHA,
  }),
  queueCase('queue repair entry: twin, bound to its ref and commit', {
    rules: rulesOf(REPAIR_ENTRY),
    workflowRef: REF_AT_REPAIR,
    workflowSha: PINNED_SHA,
  }),
  queueCase('queue repair entry: source_ref refused, ref of main', {
    rules: rulesOf(REPAIR_ENTRY),
    workflowRef: REF_AT_MAIN,
    workflowSha: PINNED_SHA,
  }),
  queueCase('queue repair entry: source_sha refused, sha is B', {
    rules: rulesOf(REPAIR_ENTRY),
    workflowRef: REF_AT_REPAIR,
  }),
  queueCase('queue subject_head: refused', { sha: OTHER_SHA }),
  queueCase('queue subject_parents (two parents): refused', { parents: [BASE_SHA, PR_HEAD] }),
  queueCase('queue subject_parents (one wrong parent): refused', { parents: [OTHER_SHA] }),
  queueCase('queue source_unbound (no entry): refused', { rules: rulesOf() }),
  queueCase('queue source_unbound (entry of another repository ID): refused', {
    rules: rulesOf(FOREIGN_ID_ENTRY),
  }),
  queueCase('queue source_unbound (entry of another path): refused', {
    rules: rulesOf(OTHER_PATH_ENTRY),
  }),
  queueCase('queue source_unbound: check 2 ends, no ref or sha reason', {
    rules: rulesOf(),
    workflowRef: REF_AT_GROUP_BRANCH,
    workflowSha: OTHER_SHA,
  }),
  queueCase('queue source_ambiguous (two own entries): refused', {
    rules: rulesOf(OWN_ENTRY, PINNED_ENTRY),
  }),
  queueCase('queue source_ambiguous: check 2 ends, no ref or sha reason', {
    rules: rulesOf(OWN_ENTRY, OWN_ENTRY),
    workflowRef: REF_AT_GROUP_BRANCH,
    workflowSha: OTHER_SHA,
  }),
  queueCase('queue source_ambiguous: twin, one own entry among foreign ones', {
    rules: rulesOf(FOREIGN_ID_ENTRY, OWN_ENTRY, OTHER_PATH_ENTRY),
  }),
  queueCase('queue rules_unreadable: fallback pair holds', { rules: UNREADABLE_RULES }),
  queueCase('queue rules_unreadable: fallback ref differs', {
    rules: UNREADABLE_RULES,
    workflowRef: REF_AT_REPAIR,
  }),
  queueCase('queue rules_unreadable: fallback sha differs', {
    rules: UNREADABLE_RULES,
    workflowSha: PINNED_SHA,
  }),
  queueCase('queue: every check refuses', {
    eventName: 'push',
    group: { ...GROUP, baseRef: 'refs/heads/release' },
    workflowRef: REF_AT_GROUP_BRANCH,
    workflowSha: OTHER_SHA,
    sha: OTHER_SHA,
    parents: [BASE_SHA, PR_HEAD],
  }),
  // Queue mode binds an unpinned entry to B; the pull request input is not read.
  queueCase('queue: the pull request branch pin input is not read', { workflowShaOnMain: false }),

  // Pull request mode. The first scenario is the twin of the single-input refusals below.
  pullCase('pr: bound to main (twin of event, base and branch pin refusals)'),
  pullCase('pr subject_event: refused, merge_group event', { eventName: 'merge_group' }),
  pullCase('pr subject_base: refused, base release', { pullRequestBase: 'release' }),
  // Reading: the base branch is compared as the plain name `main`.
  pullCase('pr subject_base: refused, base given as a full ref name', {
    pullRequestBase: 'refs/heads/main',
  }),
  pullCase('pr source_sha (branch pin): refused, not on main', { workflowShaOnMain: false }),
  pullCase('pr source_sha (pinned entry): twin, entry sha off main', {
    rules: rulesOf(PINNED_ENTRY),
    workflowSha: PINNED_SHA,
    workflowShaOnMain: false,
  }),
  pullCase('pr source_sha (pinned entry): refused, other sha on main', {
    rules: rulesOf(PINNED_ENTRY),
  }),
  pullCase('pr source_unbound: repository workflow before the entry', {
    rules: rulesOf(),
    workflowRef: REF_AT_PULL_MERGE,
    workflowSha: PR_MERGE,
    workflowShaOnMain: false,
  }),
  pullCase('pr source_ref: merge ref with an entry', { workflowRef: REF_AT_PULL_MERGE }),
  pullCase('pr source_ambiguous: refused', { rules: rulesOf(OWN_ENTRY, OWN_ENTRY) }),
  pullCase('pr rules_unreadable: fallback pair holds', { rules: UNREADABLE_RULES }),
  pullCase('pr rules_unreadable: not on main', {
    rules: UNREADABLE_RULES,
    workflowShaOnMain: false,
  }),
  pullCase('pr: no head or parent check', { sha: OTHER_SHA, parents: [] }),
];

// ---------------------------------------------------------------------------------------------
// Would-run scenarios: files
// ---------------------------------------------------------------------------------------------

const ACTION_SHA = hex('9e');
const PIN_COMMIT = hex('a7');
const OTHER_COMMIT = hex('5c');

const V1_MAIN = 'scripts/queue-gate/v1/main.ts';
const V1_REPORT = 'scripts/queue-gate/v1/report.ts';
const V1_NOTES = 'scripts/queue-gate/v1/notes.ts';
const V1_LATE = 'scripts/queue-gate/v1/late.ts';
const V1_TYPES = 'scripts/queue-gate/v1/run_info-types.ts';
const V1_EXTRA = 'scripts/queue-gate/v1/extra.ts';
const V2_MAIN = 'scripts/queue-gate/v2/main.ts';
const V2_REPORT = 'scripts/queue-gate/v2/report.ts';
const V12_MAIN = 'scripts/queue-gate/v12/main.ts';
const V12_REPORT = 'scripts/queue-gate/v12/report.ts';

function entryText(version: string, ...extraLines: readonly string[]): string {
  return moduleText(
    "import { env } from 'node:process';",
    "import { formatLine } from './report.ts';",
    ...extraLines,
    '',
    "console.log(formatLine('" + version + " ' + String(env['GITHUB_SHA'])));",
  );
}

function reportText(label: string): string {
  return moduleText(
    'export function formatLine(text: string): string {',
    "  return '[" + label + "] ' + text;",
    '}',
  );
}

const MAIN_V1 = entryText('v1');
const REPORT_V1 = reportText('queue-gate v1');
const MAIN_V2 = entryText('v2');
const REPORT_V2 = reportText('queue-gate v2');
const MAIN_V12 = entryText('v12');
const REPORT_V12 = reportText('queue-gate v12');

const CHECKOUT_STEP: Json = {
  uses: 'actions/checkout@' + ACTION_SHA,
  with: { ref: '${{ github.workflow_sha }}' },
};

function launcherStep(version: string): Json {
  return { run: 'node scripts/queue-gate/v' + version + '/main.ts' };
}

const TRIGGERS: Json = {
  pull_request: { types: ['opened', 'synchronize', 'reopened', 'ready_for_review'] },
  merge_group: {},
};

function gateJob(fields: Fields = {}): Record<string, Json> {
  return {
    'runs-on': 'ubuntu-24.04',
    permissions: { contents: 'read', actions: 'read' },
    'timeout-minutes': 10,
    steps: [CHECKOUT_STEP, launcherStep('1')],
    ...fields,
  };
}

function workflowDoc(fields: Fields = {}): Record<string, Json> {
  return {
    name: 'queue-gate',
    on: TRIGGERS,
    permissions: {},
    jobs: { 'queue-gate': gateJob() },
    ...fields,
  };
}

function workflowText(document: Json): string {
  return WORKFLOW_PREFIX + JSON.stringify(document, null, 2) + '\n';
}

function requiredWithJobs(jobs: Fields): string {
  return workflowText(workflowDoc({ jobs }));
}

function requiredWithGateJob(fields: Fields): string {
  return requiredWithJobs({ 'queue-gate': gateJob(fields) });
}

function withCrlfAfterComment(text: string): string {
  return '# prettier-ignore\r\n' + text.slice(WORKFLOW_PREFIX.length);
}

const REQUIRED_V1 = workflowText(workflowDoc());
const SHADOW_V2 = requiredWithGateJob({ steps: [CHECKOUT_STEP, launcherStep('2')] });

const PREPARE_JOB: Fields = { 'runs-on': 'ubuntu-24.04', steps: [{ run: 'echo prepared' }] };

function pinText(tag: string, commit: string = PIN_COMMIT): string {
  return jsonText({ schemaVersion: 1, tag, commit });
}

const PIN = pinText('pin-8');
const PIN_NOT_JSON = replaceOnce(PIN, '"pin-8"', "'pin-8'");
const PIN_DUPLICATE_KEY = replaceOnce(PIN, '"tag": "pin-8"', '"tag": "pin-8", "tag": "pin-8"');
const PIN_EXTRA_KEY = jsonText({ schemaVersion: 1, tag: 'pin-8', commit: PIN_COMMIT, note: 'x' });
const PIN_SCHEMA_2 = jsonText({ schemaVersion: 2, tag: 'pin-8', commit: PIN_COMMIT });
const PIN_TAG_ZERO = pinText('pin-0');
const PIN_TAG_SEVEN_DIGITS = pinText('pin-1234567');
const PIN_TAG_SIX_DIGITS = pinText('pin-123456');
const PIN_UPPER_CASE_COMMIT = pinText('pin-8', PIN_COMMIT.toUpperCase());

const CONFIG = jsonText({
  delivery: {
    stages: [
      { component: 'gate', stage: 'required' },
      { component: 'queue-gate', stage: 'observing' },
    ],
  },
});

const BASE_FILES: Files = {
  [REQUIRED_PATH]: REQUIRED_V1,
  [V1_MAIN]: MAIN_V1,
  [V1_REPORT]: REPORT_V1,
  // In the launcher folder, but outside the entry's import graph.
  [V1_NOTES]: moduleText("export const NOTES = 'not imported';"),
  [PIN_PATH]: PIN,
  [CONFIG_PATH]: CONFIG,
  'README.md': '# Temrax\n',
};

interface Extra {
  readonly launcher?: string;
  readonly tag?: string | null | 'unreadable';
  readonly shadowRunGreen?: boolean;
}

/** S and X carry the same change: parts 1 and 2 stay empty and part 3 sees the change. */
function atBoth(name: string, change: Files, extra: Extra = {}): WouldRunScenario {
  const files: Files = { ...BASE_FILES, ...change };
  return {
    name,
    launcher: V1_MAIN,
    source: files,
    subject: files,
    tag: PIN_COMMIT,
    shadowRunGreen: false,
    ...extra,
  };
}

/** S and X differ. */
function apart(name: string, atS: Files, atX: Files, extra: Extra = {}): WouldRunScenario {
  return {
    name,
    launcher: V1_MAIN,
    source: { ...BASE_FILES, ...atS },
    subject: { ...BASE_FILES, ...atX },
    tag: PIN_COMMIT,
    shadowRunGreen: false,
    ...extra,
  };
}

// The switch: S holds the shadow (launcher v2) next to the required file (launcher v1); X holds
// the shadow's bytes as the required file and no shadow; the launcher files are unchanged.
const SWITCH_AT_S: Files = { [SHADOW_PATH]: SHADOW_V2, [V2_MAIN]: MAIN_V2, [V2_REPORT]: REPORT_V2 };
const SWITCH_AT_X: Files = {
  [REQUIRED_PATH]: SHADOW_V2,
  [V2_MAIN]: MAIN_V2,
  [V2_REPORT]: REPORT_V2,
};

function switchCase(name: string, atS: Files, atX: Files, green = true): WouldRunScenario {
  return apart(
    name,
    { ...SWITCH_AT_S, ...atS },
    { ...SWITCH_AT_X, ...atX },
    {
      shadowRunGreen: green,
    },
  );
}

const SHADOW_V2_TWO_LAUNCHERS = requiredWithGateJob({
  steps: [CHECKOUT_STEP, launcherStep('2'), launcherStep('2')],
});
const SHADOW_V2_UNREADABLE = withCrlfAfterComment(SHADOW_V2);
const MAIN_V2_UNRESOLVED = entryText('v2', "import { missing } from './missing.ts';");

const MAIN_V1_SYNTAX = entryText('v1', SYNTAX_ERROR);
const MAIN_V1_RICH = moduleText(
  "import 'node:process';",
  'import {',
  '  formatLine,',
  '  formatTitle,',
  "} from './report.ts';",
  "import type { RunInfo } from './run_info-types.ts';",
  "export { formatTitle } from './report.ts';",
  "export * from './extra.ts';",
  '',
  'const info: RunInfo = { id: 1 };',
  'console.log(formatLine(formatTitle(String(info.id))));',
);
const REPORT_V1_RICH = moduleText(
  'export function formatLine(text: string): string {',
  "  return '[queue-gate v1] ' + text;",
  '}',
  '',
  'export function formatTitle(text: string): string {',
  "  return 'run ' + text;",
  '}',
);
const RICH_FILES: Files = {
  [V1_MAIN]: MAIN_V1_RICH,
  [V1_REPORT]: REPORT_V1_RICH,
  [V1_TYPES]: moduleText('export interface RunInfo {', '  readonly id: number;', '}'),
  [V1_EXTRA]: moduleText("export const EXTRA = 'extra';"),
};
const MAIN_V1_CYCLE = moduleText(
  "import { env } from 'node:process';",
  "import { formatLine } from './report.ts';",
  '',
  'export type Label = string;',
  "console.log(formatLine('v1 ' + String(env['GITHUB_SHA'])));",
);
const REPORT_V1_CYCLE = moduleText(
  "import type { Label } from './main.ts';",
  '',
  'export function formatLine(text: Label): string {',
  "  return '[queue-gate v1] ' + text;",
  '}',
);

const REQUIRED_YAML =
  WORKFLOW_PREFIX +
  moduleText(
    'name: queue-gate',
    'on:',
    '  pull_request:',
    '  merge_group:',
    'jobs:',
    '  queue-gate:',
    '    runs-on: ubuntu-24.04',
    '    steps:',
    '      - uses: actions/checkout@' + ACTION_SHA,
    '      - run: node scripts/queue-gate/v1/main.ts',
  );

// ---------------------------------------------------------------------------------------------
// Would-run scenarios
// ---------------------------------------------------------------------------------------------

export const wouldRunScenarios: readonly WouldRunScenario[] = [
  // The minimal well-formed setup; the permitted twin of every part 3 refusal below that differs
  // from it in one file or in the tag answer.
  atBoth('minimal setup (twin of the single-file part 3 refusals)', {}),

  // Part 1.
  apart('part 1 wrapper_changed: refused, entry changed', {}, { [V1_MAIN]: entryText('v1.1') }),
  apart(
    'part 1 wrapper_changed: refused, sibling changed',
    {},
    { [V1_REPORT]: reportText('queue-gate v1.1') },
  ),
  // The sibling's absence at X also leaves part 3's graph at X unresolved.
  apart('part 1 wrapper_changed: refused, sibling removed', {}, { [V1_REPORT]: null }),
  apart(
    'part 1 wrapper_changed: twin, files outside the graph changed',
    {},
    { 'README.md': '# Temrax, changed\n', [V1_NOTES]: moduleText("export const NOTES = 'new';") },
  ),
  // Part 1 follows the entry's imports at S although the entry fails the syntax predicate; part 3
  // sees the unchanged entry's syntax at X.
  apart(
    'part 1 wrapper_changed: graph at S without the syntax predicate',
    { [V1_MAIN]: MAIN_V1_SYNTAX },
    { [V1_MAIN]: MAIN_V1_SYNTAX, [V1_REPORT]: reportText('queue-gate v1.1') },
  ),
  // Only the graph's files present at S are compared; X adds the file S lacks.
  apart(
    'part 1: a graph file absent at S is not compared',
    { [V1_MAIN]: entryText('v1', "import { LATE } from './late.ts';") },
    {
      [V1_MAIN]: entryText('v1', "import { LATE } from './late.ts';"),
      [V1_LATE]: moduleText("export const LATE = 'late';"),
    },
  ),

  // Part 2.
  switchCase('part 2 switch: twin, every condition holds', {}, {}),
  switchCase('part 2 switch: refused, no shadow at S', { [SHADOW_PATH]: null }, {}),
  switchCase(
    'part 2 switch: refused, required file at X is not the shadow at S',
    {},
    {
      [REQUIRED_PATH]: workflowText(
        workflowDoc({
          name: 'queue-gate next',
          jobs: { 'queue-gate': gateJob({ steps: [CHECKOUT_STEP, launcherStep('2')] }) },
        }),
      ),
    },
  ),
  // The same bytes are the required file at X, so part 3 finds them unreadable too.
  switchCase(
    'part 2 switch: refused, shadow at S unreadable',
    { [SHADOW_PATH]: SHADOW_V2_UNREADABLE },
    { [REQUIRED_PATH]: SHADOW_V2_UNREADABLE },
  ),
  switchCase(
    'part 2 switch: refused, shadow at S with two launcher steps',
    { [SHADOW_PATH]: SHADOW_V2_TWO_LAUNCHERS },
    { [REQUIRED_PATH]: SHADOW_V2_TWO_LAUNCHERS },
  ),
  switchCase(
    'part 2 switch: refused, shadow graph at S unresolved',
    { [V2_MAIN]: MAIN_V2_UNRESOLVED },
    { [V2_MAIN]: MAIN_V2_UNRESOLVED },
  ),
  switchCase(
    'part 2 switch: refused, a shadow launcher file changed from S to X',
    {},
    { [V2_REPORT]: reportText('queue-gate v2.1') },
  ),
  switchCase('part 2 switch: refused, shadow run not green', {}, {}, false),
  switchCase('part 2 switch: twin, shadow kept at X', {}, { [SHADOW_PATH]: SHADOW_V2 }),
  apart(
    'part 2 required_file_changed: refused, arbitrary change',
    {},
    { [REQUIRED_PATH]: workflowText(workflowDoc({ name: 'queue gate' })) },
  ),
  apart('part 2 required_file_changed: refused, removed at X', {}, { [REQUIRED_PATH]: null }),

  // Part 3: the required file.
  atBoth('required_file_missing: refused', { [REQUIRED_PATH]: null }),
  atBoth('workflow_unreadable: refused, first line missing', {
    [REQUIRED_PATH]: jsonText(workflowDoc()),
  }),
  atBoth('workflow_unreadable: refused, YAML text', { [REQUIRED_PATH]: REQUIRED_YAML }),
  atBoth('workflow_unreadable: refused, duplicate key', {
    [REQUIRED_PATH]: replaceOnce(
      REQUIRED_V1,
      '"runs-on": "ubuntu-24.04"',
      '"runs-on": "ubuntu-24.04", "runs-on": "ubuntu-24.04"',
    ),
  }),
  atBoth('workflow_unreadable: refused, CRLF after the comment line', {
    [REQUIRED_PATH]: withCrlfAfterComment(REQUIRED_V1),
  }),
  // Reading: a byte order mark comes before the comment line, so the file does not begin with it.
  atBoth('workflow_unreadable: refused, byte order mark', {
    [REQUIRED_PATH]: String.fromCharCode(0xfeff) + REQUIRED_V1,
  }),
  atBoth('workflow_unreadable: refused, __proto__ key', {
    [REQUIRED_PATH]: replaceOnce(
      REQUIRED_V1,
      '"name": "queue-gate"',
      '"__proto__": {}, "name": "queue-gate"',
    ),
  }),
  // Reading: the forbidden keys are forbidden at any depth.
  atBoth('workflow_unreadable: refused, constructor key in a job', {
    [REQUIRED_PATH]: replaceOnce(
      REQUIRED_V1,
      '"timeout-minutes": 10',
      '"timeout-minutes": 10, "constructor": "x"',
    ),
  }),
  atBoth('workflow_unreadable: refused, prototype key in a job permission', {
    [REQUIRED_PATH]: replaceOnce(
      REQUIRED_V1,
      '"actions": "read"',
      '"actions": "read", "prototype": "read"',
    ),
  }),
  // Twin: the minimal setup's "timeout-minutes": 10.
  atBoth('workflow_unreadable: refused, inexact number', {
    [REQUIRED_PATH]: replaceOnce(
      REQUIRED_V1,
      '"timeout-minutes": 10',
      '"timeout-minutes": 9007199254740993',
    ),
  }),
  atBoth('workflow_unreadable: refused, document is a list', {
    [REQUIRED_PATH]: workflowText([workflowDoc()]),
  }),

  atBoth('workflow_triggers: refused, merge_group missing', {
    [REQUIRED_PATH]: workflowText(
      workflowDoc({ on: { pull_request: { types: ['opened', 'synchronize'] } } }),
    ),
  }),
  atBoth('workflow_triggers: refused, list form', {
    [REQUIRED_PATH]: workflowText(workflowDoc({ on: ['pull_request', 'merge_group'] })),
  }),
  atBoth('workflow_triggers: refused, on missing', {
    [REQUIRED_PATH]: workflowText(omit(workflowDoc(), 'on')),
  }),
  atBoth('workflow_triggers: twin, null values and a third trigger', {
    [REQUIRED_PATH]: workflowText(
      workflowDoc({ on: { pull_request: null, merge_group: null, workflow_dispatch: {} } }),
    ),
  }),

  // With no job there is no launcher step either.
  atBoth('workflow_jobs: refused, no job', { [REQUIRED_PATH]: requiredWithJobs({}) }),
  atBoth('workflow_jobs: refused, a job is not an object', {
    [REQUIRED_PATH]: requiredWithJobs({ 'queue-gate': gateJob(), notes: 'echo notes' }),
  }),
  atBoth('workflow_jobs: refused, runs-on missing', {
    [REQUIRED_PATH]: requiredWithJobs({ 'queue-gate': omit(gateJob(), 'runs-on') }),
  }),
  atBoth('workflow_jobs: refused, runs-on empty text', {
    [REQUIRED_PATH]: requiredWithGateJob({ 'runs-on': '' }),
  }),
  atBoth('workflow_jobs: refused, runs-on list with an empty text', {
    [REQUIRED_PATH]: requiredWithGateJob({ 'runs-on': ['ubuntu-24.04', ''] }),
  }),
  atBoth('workflow_jobs: twin, runs-on list', {
    [REQUIRED_PATH]: requiredWithGateJob({ 'runs-on': ['ubuntu-24.04'] }),
  }),
  atBoth('workflow_jobs: refused, job with uses', {
    [REQUIRED_PATH]: requiredWithJobs({
      'queue-gate': gateJob(),
      called: {
        'runs-on': 'ubuntu-24.04',
        uses: 'temrax/workflows/.github/workflows/check.yml@' + ACTION_SHA,
        steps: [{ run: 'echo called' }],
      },
    }),
  }),
  atBoth('workflow_jobs: refused, steps empty', {
    [REQUIRED_PATH]: requiredWithJobs({
      'queue-gate': gateJob(),
      prepare: { 'runs-on': 'ubuntu-24.04', steps: [] },
    }),
  }),
  atBoth('workflow_jobs: refused, a step is not an object', {
    [REQUIRED_PATH]: requiredWithGateJob({
      steps: [CHECKOUT_STEP, 'echo ready', launcherStep('1')],
    }),
  }),

  atBoth('workflow_needs: twin, text and list', {
    [REQUIRED_PATH]: requiredWithJobs({
      prepare: PREPARE_JOB,
      'queue-gate': gateJob({ needs: 'prepare' }),
      summary: {
        'runs-on': 'ubuntu-24.04',
        needs: ['prepare', 'queue-gate'],
        steps: [{ run: 'echo done' }],
      },
    }),
  }),
  atBoth('workflow_needs: refused, neither text nor list', {
    [REQUIRED_PATH]: requiredWithJobs({
      prepare: PREPARE_JOB,
      'queue-gate': gateJob({ needs: 42 }),
    }),
  }),
  atBoth('workflow_needs: refused, names a missing job', {
    [REQUIRED_PATH]: requiredWithJobs({
      prepare: PREPARE_JOB,
      'queue-gate': gateJob({ needs: 'build' }),
    }),
  }),
  atBoth('workflow_needs: refused, cycle', {
    [REQUIRED_PATH]: requiredWithJobs({
      prepare: { ...PREPARE_JOB, needs: 'queue-gate' },
      'queue-gate': gateJob({ needs: ['prepare'] }),
    }),
  }),
  atBoth('workflow_needs: refused, job needs itself', {
    [REQUIRED_PATH]: requiredWithGateJob({ needs: ['queue-gate'] }),
  }),

  atBoth('workflow_action_unpinned: refused, tag', {
    [REQUIRED_PATH]: requiredWithGateJob({
      steps: [{ uses: 'actions/checkout@v6' }, launcherStep('1')],
    }),
  }),
  atBoth('workflow_action_unpinned: refused, upper-case commit', {
    [REQUIRED_PATH]: requiredWithGateJob({
      steps: [{ uses: 'actions/checkout@' + ACTION_SHA.toUpperCase() }, launcherStep('1')],
    }),
  }),
  atBoth('workflow_action_unpinned: refused, local action', {
    [REQUIRED_PATH]: requiredWithGateJob({
      steps: [CHECKOUT_STEP, { uses: './.github/actions/setup' }, launcherStep('1')],
    }),
  }),
  atBoth('workflow_action_unpinned: twin, action in a sub path', {
    [REQUIRED_PATH]: requiredWithGateJob({
      steps: [
        CHECKOUT_STEP,
        { uses: 'github/codeql-action/init@' + ACTION_SHA },
        launcherStep('1'),
      ],
    }),
  }),

  atBoth('workflow_launcher: refused, no launcher step', {
    [REQUIRED_PATH]: requiredWithGateJob({
      steps: [CHECKOUT_STEP, { run: 'node scripts/queue-gate/v1/start.ts' }],
    }),
  }),
  atBoth('workflow_launcher: refused, two launcher steps in one job', {
    [REQUIRED_PATH]: requiredWithGateJob({
      steps: [CHECKOUT_STEP, launcherStep('1'), launcherStep('1')],
    }),
  }),
  atBoth('workflow_launcher: refused, launcher steps in two jobs', {
    [REQUIRED_PATH]: requiredWithJobs({ 'queue-gate': gateJob(), again: gateJob() }),
  }),
  atBoth('workflow_launcher: refused, version 0', {
    [REQUIRED_PATH]: requiredWithGateJob({ steps: [CHECKOUT_STEP, launcherStep('0')] }),
  }),
  atBoth('workflow_launcher: refused, trailing newline in run', {
    [REQUIRED_PATH]: requiredWithGateJob({
      steps: [CHECKOUT_STEP, { run: 'node scripts/queue-gate/v1/main.ts\n' }],
    }),
  }),
  atBoth(
    'workflow_launcher: twin, version 12',
    {
      [REQUIRED_PATH]: requiredWithGateJob({ steps: [CHECKOUT_STEP, launcherStep('12')] }),
      [V12_MAIN]: MAIN_V12,
      [V12_REPORT]: REPORT_V12,
    },
    { launcher: V12_MAIN },
  ),

  // Part 3: the launcher graph at X.
  atBoth('launcher_syntax: refused, entry', { [V1_MAIN]: MAIN_V1_SYNTAX }),
  atBoth('launcher_syntax: refused, sibling', {
    [V1_REPORT]: REPORT_V1 + SYNTAX_ERROR + '\n',
  }),
  atBoth('launcher_import_unresolved: refused, sibling missing', {
    [V1_MAIN]: entryText('v1', "import { missing } from './missing.ts';"),
  }),
  atBoth('launcher_import_form: refused, package import', {
    [V1_MAIN]: entryText('v1', "import { valid } from 'semver';"),
  }),
  atBoth('launcher_import_form: refused, parent-folder import', {
    [V1_MAIN]: entryText('v1', "import { shared } from '../shared.ts';"),
    'scripts/queue-gate/shared.ts': moduleText("export const shared = 'shared';"),
  }),
  atBoth('launcher_import_form: refused, nested-folder import', {
    [V1_MAIN]: entryText('v1', "import { util } from './lib/util.ts';"),
    'scripts/queue-gate/v1/lib/util.ts': moduleText("export const util = 'util';"),
  }),
  atBoth('launcher_import_form: refused, dynamic import', {
    [V1_MAIN]: entryText('v1', "const later = await import('./report.ts');"),
  }),
  atBoth('launcher_import_form: refused, require call', {
    [V1_MAIN]: entryText('v1', "const fs = require('node:fs');"),
  }),
  atBoth('launcher_import_form: refused, require call with a space', {
    [V1_MAIN]: entryText('v1', "const os = require ('node:os');"),
  }),
  atBoth('launcher_import_form: refused, createRequire', {
    [V1_MAIN]: entryText(
      'v1',
      "import { createRequire } from 'node:module';",
      'export const load = createRequire(import.meta.url);',
    ),
  }),
  atBoth('launcher_import_form: refused, import line with double quotes', {
    [V1_MAIN]: entryText('v1', 'import { formatLine as line } from "./report.ts";'),
  }),
  atBoth('launcher_import_form: refused, comment after the closing semicolon', {
    [V1_MAIN]: entryText('v1', "import { formatLine as again } from './report.ts'; // again"),
  }),
  atBoth('launcher graph: twin, multi-line, type-only, bare node: import and re-exports', {
    ...RICH_FILES,
  }),
  atBoth('launcher graph: refused, type-only import target missing', {
    ...RICH_FILES,
    [V1_TYPES]: null,
  }),
  atBoth('launcher graph: twin, import cycle', {
    [V1_MAIN]: MAIN_V1_CYCLE,
    [V1_REPORT]: REPORT_V1_CYCLE,
  }),

  // Part 3: the shadow at X.
  atBoth('shadow at X: twin, good shadow', {
    [SHADOW_PATH]: SHADOW_V2,
    [V2_MAIN]: MAIN_V2,
    [V2_REPORT]: REPORT_V2,
  }),
  atBoth('shadow at X: refused, launcher entry missing', {
    [SHADOW_PATH]: SHADOW_V2,
    [V2_REPORT]: REPORT_V2,
  }),
  atBoth('shadow at X: refused, merge_group trigger missing', {
    [SHADOW_PATH]: workflowText(
      workflowDoc({
        on: { pull_request: {} },
        jobs: { 'queue-gate': gateJob({ steps: [CHECKOUT_STEP, launcherStep('2')] }) },
      }),
    ),
    [V2_MAIN]: MAIN_V2,
    [V2_REPORT]: REPORT_V2,
  }),

  // Part 3: the pin record and the tag answer.
  atBoth('pin_unreadable: refused, record missing', { [PIN_PATH]: null }),
  atBoth('pin_unreadable: refused, not JSON', { [PIN_PATH]: PIN_NOT_JSON }),
  atBoth('pin_unreadable: refused, duplicate key', { [PIN_PATH]: PIN_DUPLICATE_KEY }),
  // Reading: "exactly schemaVersion, tag and commit" admits no other key.
  atBoth('pin_unreadable: refused, extra key', { [PIN_PATH]: PIN_EXTRA_KEY }),
  atBoth('pin_unreadable: refused, schemaVersion 2', { [PIN_PATH]: PIN_SCHEMA_2 }),
  atBoth('pin_unreadable: refused, tag pin-0', { [PIN_PATH]: PIN_TAG_ZERO }),
  atBoth('pin_unreadable: refused, seven-digit tag', { [PIN_PATH]: PIN_TAG_SEVEN_DIGITS }),
  atBoth('pin_unreadable: twin, six-digit tag', { [PIN_PATH]: PIN_TAG_SIX_DIGITS }),
  atBoth('pin_unreadable: refused, upper-case commit', { [PIN_PATH]: PIN_UPPER_CASE_COMMIT }),
  atBoth(
    'pin_unreadable: refused, the tag answer is not consulted',
    { [PIN_PATH]: null },
    { tag: 'unreadable' },
  ),
  atBoth('pin_tag_unreadable: refused', {}, { tag: 'unreadable' }),
  atBoth('pin_tag_mismatch: refused, no tag', {}, { tag: null }),
  atBoth('pin_tag_mismatch: refused, tag names another commit', {}, { tag: OTHER_COMMIT }),

  // Part 3: the configuration.
  atBoth('config_unreadable: refused, missing', { [CONFIG_PATH]: null }),
  atBoth('config_unreadable: refused, not JSON', { [CONFIG_PATH]: '{\n  "delivery": {},\n}\n' }),
  atBoth('config_unreadable: refused, a list', { [CONFIG_PATH]: '[]\n' }),
  atBoth('config_unreadable: twin, empty object', { [CONFIG_PATH]: '{}\n' }),
  // Reading: a JSON list is not an object.
  atBoth('config_stage_unreadable: refused, delivery is a list', {
    [CONFIG_PATH]: jsonText({ delivery: [] }),
  }),
  atBoth('config_stage_unreadable: refused, stages is an object', {
    [CONFIG_PATH]: jsonText({ delivery: { stages: {} } }),
  }),
  atBoth('config_stage_unreadable: refused, a record is not an object', {
    [CONFIG_PATH]: jsonText({
      delivery: { stages: [{ component: 'queue-gate', stage: 'observing' }, 'gate'] },
    }),
  }),
  atBoth('config_stage_unreadable: refused, last queue-gate stage accepted', {
    [CONFIG_PATH]: jsonText({
      delivery: {
        stages: [
          { component: 'queue-gate', stage: 'observing' },
          { component: 'queue-gate', stage: 'accepted' },
        ],
      },
    }),
  }),
  atBoth('config_stage_unreadable: twin, last queue-gate stage required after a bad one', {
    [CONFIG_PATH]: jsonText({
      delivery: {
        stages: [
          { component: 'queue-gate', stage: 'accepted' },
          { component: 'gate', stage: 'blocked' },
          { component: 'queue-gate', stage: 'required' },
        ],
      },
    }),
  }),
];

// ---------------------------------------------------------------------------------------------
// Pin scenarios
// ---------------------------------------------------------------------------------------------

function pinCase(
  name: string,
  pinRecord: string | null,
  tag: string | null | 'unreadable' = PIN_COMMIT,
): PinScenario {
  return { name, pinRecord, tag };
}

export const pinScenarios: readonly PinScenario[] = [
  pinCase('pin_unsupported: record in form, tag names its commit', PIN),
  pinCase('pin_unknown: record absent', null),
  pinCase('pin_unknown: record not JSON', PIN_NOT_JSON),
  pinCase('pin_unknown: duplicate key', PIN_DUPLICATE_KEY),
  pinCase('pin_unknown: extra key', PIN_EXTRA_KEY),
  pinCase('pin_unknown: schemaVersion 2', PIN_SCHEMA_2),
  pinCase('pin_unknown: tag pin-0', PIN_TAG_ZERO),
  pinCase('pin_unknown: seven-digit tag', PIN_TAG_SEVEN_DIGITS),
  pinCase('pin_unsupported: twin, six-digit tag', PIN_TAG_SIX_DIGITS),
  pinCase('pin_unknown: upper-case commit', PIN_UPPER_CASE_COMMIT),
  pinCase('pin_unknown: tag answer unreadable', PIN, 'unreadable'),
  pinCase('pin_unknown: no tag at origin', PIN, null),
  pinCase('pin_unknown: tag names another commit', PIN, OTHER_COMMIT),
];

// ---------------------------------------------------------------------------------------------
// Decision scenarios
// ---------------------------------------------------------------------------------------------

function decisionCase(
  name: string,
  stage: 'observing' | 'required',
  subject: readonly string[],
  pin: readonly string[],
  wouldRun: readonly string[],
): DecisionScenario {
  return { name, stage, subject, pin, wouldRun };
}

export const decisionScenarios: readonly DecisionScenario[] = [
  decisionCase('decision observing: twin, no reason passes', 'observing', [], [], []),
  decisionCase(
    'decision observing: subject reason blocks, not red',
    'observing',
    ['subject_head'],
    [],
    [],
  ),
  decisionCase(
    'decision observing: pin_unsupported blocks, not red',
    'observing',
    [],
    ['pin_unsupported'],
    [],
  ),
  decisionCase(
    'decision observing: would-run reason is red',
    'observing',
    [],
    [],
    ['wrapper_changed'],
  ),
  decisionCase(
    'decision observing: reasons of every table, red',
    'observing',
    ['source_unbound'],
    ['pin_unknown'],
    ['config_unreadable'],
  ),
  decisionCase('decision required: twin, no reason passes', 'required', [], [], []),
  decisionCase(
    'decision required: pin_unsupported is red',
    'required',
    [],
    ['pin_unsupported'],
    [],
  ),
  decisionCase(
    'decision required: subject reason is red',
    'required',
    ['rules_unreadable'],
    [],
    [],
  ),
  decisionCase(
    'decision required: would-run reason is red',
    'required',
    [],
    [],
    ['wrapper_changed'],
  ),
];

// ---------------------------------------------------------------------------------------------
// Self-check: every scenario name is unique across the four lists.
// ---------------------------------------------------------------------------------------------

{
  const seen = new Set<string>();
  const lists: readonly (readonly { readonly name: string }[])[] = [
    subjectScenarios,
    wouldRunScenarios,
    pinScenarios,
    decisionScenarios,
  ];
  for (const list of lists) {
    for (const { name } of list) {
      if (seen.has(name)) throw new Error('duplicate scenario name: ' + name);
      seen.add(name);
    }
  }
}
