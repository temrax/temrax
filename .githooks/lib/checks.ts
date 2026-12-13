// What each hook checks. Every function returns findings; preconditions that fail throw
// HookBlocked. File content is read by object id, so a path never needs quoting or parsing.
import { createHash } from 'node:crypto';

import { GitleaksBatch, scanCommitsWithGitleaks, scanStagedWithGitleaks } from './gitleaks.ts';
import {
  HookBlocked,
  exactText,
  gitBytes,
  gitConfigExactValue,
  gitConfigValue,
  gitSucceeds,
  gitText,
} from './process.ts';
import { RECORD_NAMESPACE, RECORD_REFS, STORE_ADDRESS, STORE_NAME } from './record-refs.ts';
import { scanText, type ExemptMatch, type Finding, type SearchList } from './search-list.ts';

const ZERO_OBJECT_ID = /^0+$/;
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SUBMODULE_MODE = '160000';
// Person logins and app slugs follow the same rules. Keep the ID and suffix for isAllowedAddress.
const NOREPLY_ADDRESS =
  /^(?:([0-9]+)\+)?[a-z0-9][a-z0-9-]{0,38}(\[bot\])?@users\.noreply\.github\.com$/i;
// GitHub itself commits squash merges and pull request test merges with this public address.
const GITHUB_SERVICE_ADDRESS = 'noreply@github.com';
const CHANGED_ENTRIES = ['--raw', '-z', '--no-renames', '--no-abbrev', '--diff-filter=ACMRTUX'];
// GitHub ends the subject of a squash merge with ` (#<pull request number>)`. That exact trailing
// form, once, on line 1 of a commit message is the only text the pull request number class skips.
const PULL_REQUEST_NUMBER_CLASS = 'Z10';
const SQUASH_SUFFIX = / \(#[1-9][0-9]*\)$/;

interface TreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly objectId: string;
}

export interface PushUpdate {
  readonly localRef: string;
  readonly localObjectId: string;
  readonly remoteRef: string;
  readonly remoteObjectId: string;
}

/** Parses `--raw -z` output: `:<old mode> <new mode> <old id> <new id> <status>\0<path>\0`. */
function parseRawEntries(output: string): TreeEntry[] {
  const fields = output.split('\0');
  const entries: TreeEntry[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const head = fields[index] ?? '';
    if (!head.startsWith(':')) continue;
    const [, mode = '', , objectId = ''] = head.slice(1).split(' ');
    const entryPath = fields[index + 1];
    if (entryPath === undefined) throw new HookBlocked('unexpected raw diff output');
    entries.push({ path: entryPath, mode, objectId });
    index += 1;
  }
  return entries;
}

/** A narrow exemption of one blob's content, or none; see `jobIdExemption`. */
type ContentExemption = (content: Buffer) => ExemptMatch | undefined;

/**
 * Checks a file name and its content against the search list and queues both for gitleaks, which
 * never sees names itself. `exemptFor` may exempt one exact match of the content; the name, every
 * other match and gitleaks are never exempt.
 */
function checkEntry(
  searchList: SearchList,
  entry: TreeEntry,
  context: string,
  gitleaks: GitleaksBatch,
  exemptFor?: ContentExemption,
): Finding[] {
  const findings = scanText(searchList, entry.path, `file name${context}`, entry.path);
  gitleaks.add(entry.path, `file name${context}`, entry.path);
  if (entry.mode === SUBMODULE_MODE) return findings;
  if (!OBJECT_ID.test(entry.objectId) || ZERO_OBJECT_ID.test(entry.objectId)) {
    throw new HookBlocked(`file entry without content${context}`);
  }
  // Every blob goes to gitleaks: patches omit binary files, `-diff` files and merge resolutions.
  const content = gitBytes(['cat-file', 'blob', entry.objectId]);
  findings.push(
    ...scanText(
      searchList,
      content.toString('utf8'),
      `file${context}`,
      entry.path,
      exemptFor?.(content),
    ),
  );
  gitleaks.add(content, `file${context}`, entry.path);
  return findings;
}

// The class of the session and thread identifier rule (UUID form).
const UUID_CLASS = 'Z12';
// The record kind of the two stores whose records carry a router job ID that Temrax made itself.
const JOB_ID_KINDS: ReadonlyMap<string, 'verdict' | 'role-result'> = new Map([
  ['refs/temrax/verdicts', 'verdict'],
  ['refs/temrax/results', 'role-result'],
]);
const exactUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The record reader of `packages/schema` that the job ID exemption reads a blob with. */
export interface RecordReader {
  /** `parseGovernanceRecord`: the exact reader; it throws on anything outside the record's form. */
  parse(text: string, kind: 'verdict' | 'role-result'): unknown;
  /** `canonicalGovernanceText`: the one byte form of a record. */
  canonical(record: unknown): string;
}

/**
 * Loads the record reader from `packages/schema/src/` beside this hooks folder, for the job ID
 * exemption only. The hooks stay self-contained: they never import it statically, and a hooks
 * folder without it (a copy, an older checkout) loads nothing, so no blob gets the exemption and
 * every blob is scanned whole, as before (fail closed).
 */
export async function loadRecordReader(): Promise<RecordReader | null> {
  try {
    const url = new URL('../../packages/schema/src/governance.ts', import.meta.url);
    const loaded: Record<string, unknown> = await import(url.href);
    const parse = loaded['parseGovernanceRecord'];
    const canonical = loaded['canonicalGovernanceText'];
    if (typeof parse !== 'function' || typeof canonical !== 'function') return null;
    return {
      parse: (text, kind) => parse(text, kind),
      canonical: (record) => canonical(record),
    };
  } catch {
    return null;
  }
}

/** Whether a push updates a store whose records carry a job ID, so the reader may be needed. */
export function bringsJobIdRecords(input: string): boolean {
  try {
    return parsePushUpdates(input).some(
      (update) => JOB_ID_KINDS.has(update.remoteRef) && !ZERO_OBJECT_ID.test(update.localObjectId),
    );
  } catch {
    return false; // the push check refuses that input itself
  }
}

/**
 * The exemption of a verdict or role result blob: when the blob is exactly a record of its store's
 * kind (exact UTF-8, read by the record reader, its canonical text), a match of the UUID class
 * that lies wholly inside the value of `job.id` is not a hit, whichever list's rule of that class
 * found it (a rule may match the whole UUID or a part of it). `job.id` is the router job Temrax
 * itself names with a random UUID, not a session or thread. Any other blob, match, class or field
 * is scanned as before; a match that reaches past the value is a hit.
 */
function jobIdExemption(
  reader: RecordReader,
  kind: 'verdict' | 'role-result',
  content: Buffer,
): ExemptMatch | undefined {
  let text: string;
  let id: string;
  try {
    text = exactUtf8.decode(content);
    const record = reader.parse(text, kind);
    if (reader.canonical(record) !== text) return undefined;
    const job = (record as { readonly job?: { readonly id?: unknown } }).job;
    if (typeof job?.id !== 'string') return undefined;
    id = job.id;
  } catch {
    return undefined;
  }
  // In the canonical text `job` is a top-level key once, and a quote inside a string value is
  // escaped, so this text occurs once and names exactly where the value stands.
  const prefix = '"job":{"id":';
  if (JSON.stringify(id) !== `"${id}"`) return undefined; // the value is written as it is
  const needle = `${prefix}"${id}",`;
  const at = text.indexOf(needle);
  if (at < 0 || text.indexOf(needle, at + 1) >= 0) return undefined;
  const start = at + prefix.length + 1;
  const end = start + id.length;
  return (rule, line, from, to) =>
    rule.ruleClass === UUID_CLASS && line === 1 && from >= start && to <= end;
}

/** pre-commit and pre-merge-commit: gitleaks over the staged changes, then every staged file. */
export function checkStagedChanges(searchList: SearchList): Finding[] {
  const findings = scanStagedWithGitleaks();
  const gitleaks = new GitleaksBatch();
  const entries = parseRawEntries(gitText(['diff', '--cached', ...CHANGED_ENTRIES]));
  for (const entry of entries) findings.push(...checkEntry(searchList, entry, '', gitleaks));
  findings.push(...gitleaks.scan());
  return findings;
}

/** Where GitHub's squash suffix starts on line 1, or undefined when line 1 does not end with it. */
function squashSuffixStart(message: string): number | undefined {
  const lineEnd = message.search(/\r?\n/);
  const subject = lineEnd === -1 ? message : message.slice(0, lineEnd);
  return SQUASH_SUFFIX.exec(subject)?.index;
}

/**
 * A commit message against the search list. Every rule reads the message as it is; a match of the
 * pull request number class that lies wholly inside the squash suffix of line 1 is not a hit.
 */
export function scanCommitMessage(
  searchList: SearchList,
  message: string,
  place: string,
): Finding[] {
  const suffixStart = squashSuffixStart(message);
  if (suffixStart === undefined) return scanText(searchList, message, place);
  return scanText(searchList, message, place, undefined, (rule, line, start) => {
    return rule.ruleClass === PULL_REQUEST_NUMBER_CLASS && line === 1 && start >= suffixStart;
  });
}

/** commit-msg: the whole file, because text after a scissors line survives some cleanup modes. */
export function checkMessageText(searchList: SearchList, message: string): Finding[] {
  const gitleaks = new GitleaksBatch();
  gitleaks.add(message, 'commit message');
  return [...scanCommitMessage(searchList, message, 'commit message'), ...gitleaks.scan()];
}

export function isAllowedAddress(address: string): boolean {
  const match = NOREPLY_ADDRESS.exec(address);
  if (!match) return address.toLowerCase() === GITHUB_SERVICE_ADDRESS;
  // GitHub always writes an app bot with an ID and a lowercase suffix, even on queue commits.
  const [, id, suffix] = match;
  return suffix === undefined || (id !== undefined && suffix === '[bot]');
}

/** What a pushed commit's metadata must satisfy, beside the content checks every commit gets. */
interface CommitCheck {
  check(commit: string, label: string, gitleaks: GitleaksBatch): Finding[];
}

function noreplyFinding(place: string): Finding {
  return { list: 'identity', rule: 'rule noreply-address', ruleClass: 'S0', place };
}

// A tagger line as Git writes it: `tagger <name> <<address>> <seconds> <zone>`.
const TAGGER_LINE = /^tagger ([^<>\n]*) <([^<>\n]*)> [0-9]+ [+-][0-9]{4}$/;

/**
 * Author and committer address: each must be a GitHub `noreply` address (or GitHub's service
 * address), and each is scanned like any text. The author's own configured address carries the
 * account login and id, which identity metadata may show; for that one address the private rules
 * are skipped, the general rules and gitleaks still apply. A tag object's tagger meets the same
 * rule (`checkTagger`).
 */
class IdentityCheck implements CommitCheck {
  private readonly searchList: SearchList;
  private readonly generalOnly: SearchList;
  private readonly ownAddress: string | undefined;
  private readonly ownName: string | undefined;

  constructor(searchList: SearchList) {
    this.searchList = searchList;
    this.generalOnly = {
      ...searchList,
      rules: searchList.rules.filter((rule) => rule.kind === 'general'),
    };
    this.ownAddress = gitConfigValue('user.email')?.toLowerCase();
    // As stored: a configured name with a space Git trims from the tag is another name.
    this.ownName = gitConfigExactValue('user.name');
  }

  check(commit: string, label: string, gitleaks: GitleaksBatch): Finding[] {
    // Both fields kept apart, empty values included.
    const fields = gitText(['log', '-1', '--format=%ae%x00%ce', commit])
      .replace(/\r?\n$/, '')
      .split('\0');
    const findings: Finding[] = [];
    if (fields.length !== 2 || !fields.every(isAllowedAddress)) {
      findings.push(noreplyFinding(`author or committer of ${label}`));
    }
    for (const address of fields) {
      findings.push(
        ...this.scanAddress(address, `author or committer address of ${label}`, gitleaks),
      );
    }
    return findings;
  }

  /**
   * The tagger line of a tag object, or undefined when it has none. The address must meet the
   * `noreply` rule; a missing tagger or a line not in Git's form fails it, and such a line is
   * scanned whole. Address and name are scanned apart. The name of the own configured identity
   * (the configured `user.name` with the own address) is metadata like the own address: the
   * private rules skip it; every other name gets the whole list. Only a tag object that is exact
   * UTF-8 (`exact`) can name the own identity: a name decoded with replacements is not its bytes.
   */
  checkTagger(
    line: string | undefined,
    label: string,
    gitleaks: GitleaksBatch,
    exact: boolean,
  ): Finding[] {
    const place = `tagger of tag ${label}`;
    if (line === undefined) return [noreplyFinding(place)];
    const parts = TAGGER_LINE.exec(line);
    if (!parts) {
      gitleaks.add(line, place);
      return [noreplyFinding(place), ...scanText(this.searchList, line, place)];
    }
    const [, name = '', address = ''] = parts;
    const findings = isAllowedAddress(address) ? [] : [noreplyFinding(place)];
    findings.push(...this.scanAddress(address, `tagger address of tag ${label}`, gitleaks));
    const namePlace = `tagger name of tag ${label}`;
    const ownIdentity = exact && this.isOwnAddress(address) && name === this.ownName;
    findings.push(...scanText(ownIdentity ? this.generalOnly : this.searchList, name, namePlace));
    gitleaks.add(name, namePlace);
    return findings;
  }

  private isOwnAddress(address: string): boolean {
    return address.toLowerCase() === this.ownAddress;
  }

  private scanAddress(address: string, place: string, gitleaks: GitleaksBatch): Finding[] {
    const list = this.isOwnAddress(address) ? this.generalOnly : this.searchList;
    gitleaks.add(address, place);
    return scanText(list, address, place);
  }
}

/** A tag object as its raw text names it. */
interface TagObject {
  readonly target: string;
  readonly targetType: string;
  readonly name: string;
  readonly tagger: string | undefined;
  /** Every header line beyond `object`, `type`, `tag` and `tagger`. */
  readonly otherHeaders: readonly string[];
  /** Everything after the headers, a signature included. */
  readonly message: string;
  /** Whether the raw object is exact UTF-8, so that its text is its bytes. */
  readonly exactUtf8: boolean;
}

const TAG_HEADERS = /^object (\S+)\ntype (\S+)\ntag ([^\n]*)(?:\n|$)/;

/** Reads a tag object; one whose first three headers are not in Git's form blocks. */
function readTagObject(objectId: string): TagObject {
  const bytes = gitBytes(['cat-file', 'tag', objectId]);
  const exact = exactText(bytes);
  // Scanned as Git's text output is everywhere else: invalid bytes read as replacements.
  const raw = exact ?? bytes.toString('utf8');
  const end = raw.indexOf('\n\n');
  const head = end < 0 ? raw : raw.slice(0, end + 1);
  const parts = TAG_HEADERS.exec(head);
  if (!parts) throw new HookBlocked('tag object not in its form');
  const [whole, target = '', targetType = '', name = ''] = parts;
  const rest = head.slice(whole.length).split('\n').filter(Boolean);
  const tagger = rest[0]?.startsWith('tagger ') ? rest.shift() : undefined;
  return {
    target,
    targetType,
    name,
    tagger,
    otherHeaders: rest,
    message: end < 0 ? '' : raw.slice(end + 2),
    exactUtf8: exact !== undefined,
  };
}

/**
 * Every tag object from `tagId` down to the first object that is no tag: its name, any further
 * header and its message against the search list and gitleaks, and its tagger by the identity
 * rule. The next object's type is read from Git, never taken from the tag's own `type` header; a
 * header that names another type blocks.
 */
function checkTagChain(searchList: SearchList, tagId: string): Finding[] {
  const identity = new IdentityCheck(searchList);
  const gitleaks = new GitleaksBatch();
  const findings: Finding[] = [];
  const seen = new Set<string>();
  let current = tagId;
  for (;;) {
    if (seen.has(current)) throw new HookBlocked('tag object names itself');
    seen.add(current);
    const tag = readTagObject(current);
    const label = current.slice(0, 12);
    const texts: ReadonlyArray<readonly [string, string]> = [
      [tag.name, `name in tag ${label}`],
      [tag.otherHeaders.join('\n'), `header of tag ${label}`],
      [tag.message, `message of tag ${label}`],
    ];
    for (const [text, place] of texts) {
      if (text === '') continue;
      findings.push(...scanText(searchList, text, place));
      gitleaks.add(text, place);
    }
    findings.push(...identity.checkTagger(tag.tagger, label, gitleaks, tag.exactUtf8));
    const targetType = objectType(tag.target);
    if (targetType !== tag.targetType) throw new HookBlocked('tag object names another type');
    if (targetType !== 'tag') break;
    current = tag.target;
  }
  findings.push(...gitleaks.scan());
  return findings;
}

const STORE_SIGNATURE =
  /^Temrax verify <verify@temrax\.invalid> (?:0|[1-9][0-9]{0,15}) [+-][0-9]{4}$/;
const STORE_ENTRY = /^100644 blob ([0-9a-f]{40}|[0-9a-f]{64})\t([0-9a-f]{64})$/;

/** A tree entry of a record store: a regular blob named by the SHA-256 of its own bytes. */
function isStoreEntry(entry: string): boolean {
  const match = STORE_ENTRY.exec(entry);
  if (!match) return false;
  const digest = createHash('sha256').update(gitBytes(['cat-file', 'blob', match[1]!]));
  return digest.digest('hex') === match[2];
}

/**
 * A commit of a record ref is in its store's form: a tree, at most one parent, the stores' fixed
 * identity as author and committer, exactly the store's message, and a tree of regular blobs, each
 * named by the SHA-256 of its bytes. Its content is scanned like every other commit's.
 */
class RecordCommitCheck implements CommitCheck {
  private readonly ref: string;
  private readonly message: string;

  constructor(ref: string, message: string) {
    this.ref = ref;
    this.message = message;
  }

  check(commit: string, label: string, gitleaks: GitleaksBatch): Finding[] {
    const raw = gitText(['cat-file', 'commit', commit]);
    gitleaks.add(`${STORE_NAME} ${STORE_ADDRESS}`, `author or committer of ${label}`);
    const end = raw.indexOf('\n\n');
    const headers = end < 0 ? [] : raw.slice(0, end).split('\n');
    const named = (line: string | undefined, name: string, form: RegExp) =>
      line !== undefined && line.startsWith(`${name} `) && form.test(line.slice(name.length + 1));
    const people = named(headers[1], 'parent', OBJECT_ID) ? headers.slice(2) : headers.slice(1);
    const tree = gitText(['ls-tree', '-z', '--full-tree', commit]).split('\0').filter(Boolean);
    const inForm =
      end >= 0 &&
      raw.slice(end + 2) === `${this.message}\n` &&
      named(headers[0], 'tree', OBJECT_ID) &&
      people.length === 2 &&
      named(people[0], 'author', STORE_SIGNATURE) &&
      named(people[1], 'committer', STORE_SIGNATURE) &&
      tree.every(isStoreEntry);
    if (inForm) return [];
    return [
      {
        list: 'push',
        rule: 'rule record-commit-form',
        ruleClass: 'push',
        place: `commit ${label} of a record ref`,
        name: this.ref,
      },
    ];
  }
}

/** Tracks what was already scanned, so a range scan reads each name and blob pair once. */
class ScanMemory {
  private readonly seen = new Set<string>();

  isNew(entry: TreeEntry): boolean {
    const key = `${entry.path}\0${entry.objectId}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }
}

/** One commit: message, author and committer address, and every file it adds or changes. */
function checkCommit(
  searchList: SearchList,
  commit: string,
  memory: ScanMemory,
  identity: CommitCheck,
  gitleaks: GitleaksBatch,
  exemptFor?: ContentExemption,
): Finding[] {
  const label = commit.slice(0, 12);
  const message = gitText(['log', '-1', '--format=%B', commit]);
  gitleaks.add(message, `message of ${label}`);
  const findings = [
    ...scanCommitMessage(searchList, message, `message of ${label}`),
    ...identity.check(commit, label, gitleaks),
  ];
  const entries = parseRawEntries(
    gitText(['diff-tree', '--no-commit-id', '-r', '--root', '-m', ...CHANGED_ENTRIES, commit]),
  );
  for (const entry of entries) {
    if (memory.isNew(entry)) {
      findings.push(...checkEntry(searchList, entry, ` @${label}`, gitleaks, exemptFor));
    }
  }
  return findings;
}

function checkCommitRange(
  searchList: SearchList,
  range: readonly string[],
  identity: CommitCheck = new IdentityCheck(searchList),
  exemptFor?: ContentExemption,
): Finding[] {
  const commits = gitText(['rev-list', ...range])
    .split(/\r?\n/)
    .filter(Boolean);
  const memory = new ScanMemory();
  const gitleaks = new GitleaksBatch();
  const findings = commits.flatMap((commit) =>
    checkCommit(searchList, commit, memory, identity, gitleaks, exemptFor),
  );
  findings.push(...gitleaks.scan());
  if (commits.length > 0) findings.push(...scanCommitsWithGitleaks(range));
  return findings;
}

export function parsePushUpdates(input: string): PushUpdate[] {
  return input
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [localRef, localObjectId, remoteRef, remoteObjectId, extra] = line.split(' ');
      if (!localRef || !localObjectId || !remoteRef || !remoteObjectId || extra !== undefined) {
        throw new HookBlocked('unexpected pre-push input');
      }
      return { localRef, localObjectId, remoteRef, remoteObjectId };
    });
}

/**
 * Commits the push destination itself advertises outside the record namespace and that exist here.
 * Local remote-tracking refs prove nothing about the destination (a different push URL, stale
 * refs), and a record commit at the destination proves nothing about a branch or tag: a new ref of
 * those still has every such commit checked by the `noreply` rule.
 */
function commitsKnownToDestination(destination: string): string[] {
  if (!destination || destination.startsWith('-')) {
    throw new HookBlocked('pre-push without a usable destination');
  }
  let advertised: string;
  try {
    advertised = gitText(['ls-remote', '--', destination]);
  } catch {
    throw new HookBlocked('state of the push destination unknown (ls-remote failed)');
  }
  const known = new Set<string>();
  for (const line of advertised.split(/\r?\n/)) {
    const [objectId = '', ref = ''] = line.split('\t');
    if (ref.startsWith(RECORD_NAMESPACE)) continue;
    if (OBJECT_ID.test(objectId) && gitSucceeds(['cat-file', '-e', `${objectId}^{commit}`])) {
      known.add(objectId);
    }
  }
  return [...known];
}

function pushRuleFinding(rule: string, update: PushUpdate): Finding {
  return {
    list: 'push',
    rule: `rule ${rule}`,
    ruleClass: 'push',
    place: 'remote ref',
    name: update.remoteRef,
  };
}

function checkRefNames(searchList: SearchList, update: PushUpdate): Finding[] {
  const gitleaks = new GitleaksBatch();
  gitleaks.add([update.localRef, update.remoteRef, ''].join('\n'), 'ref names', '');
  return [
    ...scanText(searchList, update.localRef, 'local ref name', update.localRef),
    ...scanText(searchList, update.remoteRef, 'remote ref name', update.remoteRef),
    ...gitleaks.scan(),
  ];
}

/** Returns a blocking finding when the update may not happen at all. */
function refusedUpdate(update: PushUpdate): Finding | undefined {
  const remoteExists = !ZERO_OBJECT_ID.test(update.remoteObjectId);
  if (update.remoteRef.startsWith('refs/tags/') && remoteExists) {
    return pushRuleFinding('existing-tag', update); // a published tag never moves or disappears
  }
  if (ZERO_OBJECT_ID.test(update.localObjectId) || !remoteExists) return undefined;
  if (!gitSucceeds(['cat-file', '-e', `${update.remoteObjectId}^{commit}`])) {
    return pushRuleFinding('remote-state-unknown', update);
  }
  if (!gitSucceeds(['merge-base', '--is-ancestor', update.remoteObjectId, update.localObjectId])) {
    return pushRuleFinding('non-fast-forward', update);
  }
  return undefined;
}

/** The parents a raw commit names in its headers, in order. */
function rawParents(commit: string): string[] {
  const raw = gitText(['cat-file', 'commit', commit]);
  const end = raw.indexOf('\n\n');
  const headers = (end < 0 ? raw : raw.slice(0, end)).split('\n');
  return headers.filter((line) => line.startsWith('parent ')).map((line) => line.slice(7));
}

/**
 * Whether the commits of `range` form one unbroken chain from `tip` by the parents their raw
 * objects name: the first listed is `tip`, each listed commit's one parent is the next one listed,
 * and the last one's is `oldTip` (none for a new ref). Git's walk stops at a shallow boundary; the
 * raw parents do not.
 */
function isWholeChain(range: readonly string[], tip: string, oldTip: string | null): boolean {
  const commits = gitText(['rev-list', '--topo-order', ...range])
    .split(/\r?\n/)
    .filter(Boolean);
  if (commits[0] !== tip) return false;
  return commits.every((commit, index) => {
    const parents = rawParents(commit);
    const expected = commits[index + 1] ?? oldTip;
    return expected === null
      ? parents.length === 0
      : parents.length === 1 && parents[0] === expected;
  });
}

/** The type of an object as Git names it (`commit`, `tag`, `tree`, `blob`). */
function objectType(objectId: string): string {
  if (!OBJECT_ID.test(objectId)) throw new HookBlocked('pushed object id not in its form');
  return gitText(['cat-file', '-t', objectId]).trim();
}

/**
 * A push to a record ref: only the listed refs, never a deletion. Answers the store message of a
 * listed ref, a refusing finding, or `null` for a ref outside the record namespace.
 */
function recordUpdate(update: PushUpdate): { readonly message: string } | Finding | null {
  if (!update.remoteRef.startsWith(RECORD_NAMESPACE)) return null;
  const message = RECORD_REFS.get(update.remoteRef);
  if (message === undefined) return pushRuleFinding('record-ref-unlisted', update);
  if (ZERO_OBJECT_ID.test(update.localObjectId))
    return pushRuleFinding('record-ref-deletion', update); // the stores only grow
  return { message };
}

/** pre-push: ref names, push rules, and every commit the destination does not have yet. */
export function checkPush(
  searchList: SearchList,
  destination: string,
  input: string,
  reader: RecordReader | null = null,
): Finding[] {
  const findings: Finding[] = [];
  let knownCommits: string[] | undefined;
  for (const update of parsePushUpdates(input)) {
    findings.push(...checkRefNames(searchList, update));
    const record = recordUpdate(update);
    if (record !== null && 'rule' in record) {
      findings.push(record);
      continue;
    }
    const refusal = refusedUpdate(update);
    if (refusal) {
      findings.push(refusal);
      continue;
    }
    if (ZERO_OBJECT_ID.test(update.localObjectId)) continue; // deletion: nothing is sent
    // What is pushed must be a commit, or for a branch or tag a tag of one: a ref to a blob or a
    // tree would bring content no commit check reads. A record ref takes a commit only.
    const pushed = objectType(update.localObjectId);
    const peelsToCommit =
      pushed === 'tag' && gitSucceeds(['cat-file', '-e', `${update.localObjectId}^{commit}`]);
    if (pushed !== 'commit' && (record !== null || !peelsToCommit)) {
      findings.push(
        pushRuleFinding(record === null ? 'object-not-commit' : 'record-commit-form', update),
      );
      continue;
    }
    // An annotated tag carries text of its own beside the commits it names: its name, tagger and
    // message, and those of every tag it names in turn. Each is checked, also one the destination
    // already holds.
    if (pushed === 'tag') findings.push(...checkTagChain(searchList, update.localObjectId));
    let range: string[];
    if (record !== null && ZERO_OBJECT_ID.test(update.remoteObjectId)) {
      // A new record ref: every commit of its chain, also one the destination holds elsewhere.
      range = [update.localObjectId];
    } else if (ZERO_OBJECT_ID.test(update.remoteObjectId)) {
      knownCommits ??= commitsKnownToDestination(destination);
      range = [update.localObjectId, ...knownCommits.map((commit) => `^${commit}`)];
    } else {
      range = [`${update.remoteObjectId}..${update.localObjectId}`];
    }
    // The commits a record ref's update adds must be its whole chain down to the old tip (or to the
    // first commit), by the parents the raw commits name: a walk Git cuts short at a shallow
    // boundary would leave a commit unchecked.
    if (record !== null) {
      const oldTip = ZERO_OBJECT_ID.test(update.remoteObjectId) ? null : update.remoteObjectId;
      if (!isWholeChain(range, update.localObjectId, oldTip)) {
        findings.push(pushRuleFinding('record-commit-form', update));
        continue;
      }
    }
    // A record ref's commits carry the stores' identity and message instead of a noreply address.
    const identity =
      record === null ? undefined : new RecordCommitCheck(update.remoteRef, record.message);
    // A verdict or role result names its router job by a UUID Temrax made: that one value is no
    // session or thread identifier. Without the record reader there is no exemption.
    const kind = record === null ? undefined : JOB_ID_KINDS.get(update.remoteRef);
    const exemptFor =
      kind === undefined || reader === null
        ? undefined
        : (content: Buffer) => jobIdExemption(reader, kind, content);
    findings.push(...checkCommitRange(searchList, range, identity, exemptFor));
  }
  return findings;
}

/** Every commit reachable from the given revisions, as a push to an empty destination sees them. */
export function checkHistory(searchList: SearchList, revisions: readonly string[]): Finding[] {
  if (revisions.length === 0 || revisions.some((revision) => revision.startsWith('-'))) {
    throw new HookBlocked('scan-history needs revisions, not options');
  }
  return checkCommitRange(searchList, revisions);
}

/** A text that no Git hook sees, such as a pull request body. */
export function checkText(searchList: SearchList, text: string, name: string): Finding[] {
  const gitleaks = new GitleaksBatch();
  gitleaks.add(text, 'text', name);
  return [...gitleaks.scan(), ...scanText(searchList, text, 'text', name)];
}
