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
  runProcess,
} from './process.ts';
import { RECORD_NAMESPACE, RECORD_REFS, STORE_ADDRESS, STORE_NAME } from './record-refs.ts';
import { scanBlob, scanText, type Finding, type SearchList } from './search-list.ts';

const ZERO_OBJECT_ID = /^0+$/;
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SUBMODULE_MODE = '160000';
// Person logins and app slugs follow the same rules. Keep the ID and suffix for isAllowedAddress.
const NOREPLY_ADDRESS =
  /^(?:([0-9]+)\+)?[a-z0-9][a-z0-9-]{0,38}(\[bot\])?@users\.noreply\.github\.com$/i;
// GitHub itself commits squash merges and pull request test merges with this public address.
const GITHUB_SERVICE_ADDRESS = 'noreply@github.com';
const CHANGED_ENTRIES = ['--raw', '-z', '--no-renames', '--no-abbrev', '--diff-filter=ACMRTUX'];
const RAW_DIFF_HEADER =
  /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}(?:[0-9a-f]{24})?) ([0-9a-f]{40}(?:[0-9a-f]{24})?) ([ACMRTUX][0-9]{0,3})$/;
const CAT_FILE_HEADER = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) ([a-z]+) (0|[1-9][0-9]*)$/;
const ALLOWED_COMMIT_ENCODING = /^(?:utf-?8|iso-?8859-?1|latin1)$/i;
export const DIFF_TREE_SENTINEL = '//TEMRAX-DIFF-TREE-END//';
interface TreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly objectId: string;
}

function parseRawDiffHeader(field: string): { readonly mode: string; readonly objectId: string } {
  const match = RAW_DIFF_HEADER.exec(field);
  if (!match) throw new HookBlocked('unexpected raw diff output');
  return { mode: match[2]!, objectId: match[4]! };
}

export interface PushUpdate {
  readonly localRef: string;
  readonly localObjectId: string;
  readonly remoteRef: string;
  readonly remoteObjectId: string;
}

/** Parses `--raw -z` output: `:<old mode> <new mode> <old id> <new id> <status>\0<path>\0`. */
function parseRawEntries(output: string): TreeEntry[] {
  if (output === '') return [];
  const fields = output.split('\0');
  if (fields.at(-1) !== '') throw new HookBlocked('unexpected raw diff output');
  const entries: TreeEntry[] = [];
  for (let index = 0; index < fields.length - 1; index += 2) {
    const head = fields[index]!;
    const { mode, objectId } = parseRawDiffHeader(head);
    const entryPath = fields[index + 1];
    if (entryPath === undefined || index + 1 >= fields.length - 1) {
      throw new HookBlocked('unexpected raw diff output');
    }
    entries.push({ path: entryPath, mode, objectId });
  }
  return entries;
}

interface RawGitObject {
  readonly type: string;
  readonly body: Buffer;
}

/** Parses `git cat-file --batch` stdout fail-closed against the exact expected object IDs. */
export function parseCatFileBatch(
  expectedIds: readonly string[],
  raw: Buffer,
): ReadonlyMap<string, RawGitObject> {
  const objects = new Map<string, RawGitObject>();
  let offset = 0;
  for (const expected of expectedIds) {
    const nl = raw.indexOf(0x0a, offset);
    if (nl === -1) throw new HookBlocked('unexpected git cat-file --batch output');
    const header = raw.subarray(offset, nl).toString('utf8');
    offset = nl + 1;
    const match = CAT_FILE_HEADER.exec(header);
    if (!match || match[1] !== expected) {
      throw new HookBlocked('unexpected git cat-file --batch output');
    }
    const size = Number(match[3]);
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      offset + size + 1 > raw.length ||
      raw[offset + size] !== 0x0a
    ) {
      throw new HookBlocked('unexpected git cat-file --batch output');
    }
    objects.set(expected, { type: match[2]!, body: raw.subarray(offset, offset + size) });
    offset += size + 1;
  }
  if (offset !== raw.length) throw new HookBlocked('unexpected git cat-file --batch output');
  return objects;
}

/** Reads many Git objects in one `git cat-file --batch` call; any missing or malformed entry blocks. */
function catFileBatch(objectIds: readonly string[]): ReadonlyMap<string, RawGitObject> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of objectIds) {
    if (!OBJECT_ID.test(id)) throw new HookBlocked('object id not in its form');
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  if (unique.length === 0) return new Map();
  const result = runProcess('git', ['cat-file', '--batch'], `${unique.join('\n')}\n`);
  if (result.status !== 0) throw new HookBlocked(`git cat-file failed (exit ${result.status})`);
  return parseCatFileBatch(unique, result.stdout);
}

function readBlobs(objectIds: readonly string[]): ReadonlyMap<string, Buffer> {
  const objects = catFileBatch(objectIds);
  const blobs = new Map<string, Buffer>();
  for (const [id, entry] of objects) {
    if (entry.type !== 'blob') throw new HookBlocked('unexpected git cat-file --batch output');
    blobs.set(id, entry.body);
  }
  return blobs;
}

function readCommits(commits: readonly string[]): ReadonlyMap<string, string> {
  const objects = catFileBatch(commits);
  const texts = new Map<string, string>();
  for (const [id, entry] of objects) {
    if (entry.type !== 'commit') throw new HookBlocked('unexpected git cat-file --batch output');
    texts.set(id, entry.body.toString('utf8'));
  }
  return texts;
}

interface CommitMeta {
  readonly message: string;
  readonly emails: readonly [string, string];
}

/** Rejects NUL bytes and recoding headers that could introduce NUL truncation in `git log`. */
function assertSafeCommitObject(raw: Buffer): void {
  if (raw.includes(0x00)) throw new HookBlocked('commit object contains NUL byte');
  const split = raw.indexOf('\n\n');
  const headerText = (split === -1 ? raw : raw.subarray(0, split)).toString('utf8');
  let sawEncoding = false;
  let prevWasEncoding = false;
  for (const line of headerText.split('\n')) {
    if (prevWasEncoding && line.startsWith(' ')) {
      throw new HookBlocked('unsupported commit encoding');
    }
    prevWasEncoding = false;
    if (!/^encoding(?:\s|$)/i.test(line)) continue;
    if (
      sawEncoding ||
      !line.startsWith('encoding ') ||
      !ALLOWED_COMMIT_ENCODING.test(line.slice('encoding '.length))
    ) {
      throw new HookBlocked('unsupported commit encoding');
    }
    sawEncoding = true;
    prevWasEncoding = true;
  }
}

/** Reads commit metadata via `git log` in UTF-8 after verifying raw commits are NUL-safe. */
function readCommitMeta(commits: readonly string[]): ReadonlyMap<string, CommitMeta> {
  const rawCommits = catFileBatch(commits);
  const unique: string[] = [];
  for (const [oid, entry] of rawCommits) {
    if (entry.type !== 'commit') throw new HookBlocked('unexpected git cat-file --batch output');
    assertSafeCommitObject(entry.body);
    unique.push(oid);
  }
  const meta = new Map<string, CommitMeta>();
  if (unique.length === 0) return meta;
  const result = runProcess(
    'git',
    [
      '-c',
      'i18n.logOutputEncoding=UTF-8',
      '-c',
      'i18n.commitEncoding=UTF-8',
      'log',
      '--no-walk=unsorted',
      '--stdin',
      '-z',
      '--encoding=UTF-8',
      '--format=%H%n%ae%n%ce%n%B',
    ],
    `${unique.join('\n')}\n`,
  );
  if (result.status !== 0) throw new HookBlocked(`git log failed (exit ${result.status})`);
  const records = result.stdout.toString('utf8').split('\0');
  if (records.length !== unique.length + 1 || records[unique.length] !== '') {
    throw new HookBlocked('unexpected git log output');
  }
  for (let index = 0; index < unique.length; index += 1) {
    const record = records[index]!;
    const nl1 = record.indexOf('\n');
    const nl2 = nl1 === -1 ? -1 : record.indexOf('\n', nl1 + 1);
    const nl3 = nl2 === -1 ? -1 : record.indexOf('\n', nl2 + 1);
    if (nl1 === -1 || nl2 === -1 || nl3 === -1) {
      throw new HookBlocked('unexpected git log output');
    }
    const oid = record.slice(0, nl1);
    if (oid !== unique[index]) throw new HookBlocked('unexpected git log output');
    meta.set(oid, {
      emails: [record.slice(nl1 + 1, nl2), record.slice(nl2 + 1, nl3)],
      message: `${record.slice(nl3 + 1)}\n`,
    });
  }
  return meta;
}

/** Parses batched `git diff-tree --stdin --always -r --root -m --raw -z` output fail-closed. */
export function parseBatchedDiffEntries(
  commits: readonly string[],
  output: string,
): ReadonlyMap<string, readonly TreeEntry[]> {
  if (commits.length === 0) {
    if (output !== '') throw new HookBlocked('unexpected raw diff output');
    return new Map();
  }
  const byCommit = new Map<string, TreeEntry[]>(commits.map((commit) => [commit, []]));
  const fields = output.split('\0');
  if (fields.length < 2 || fields.at(-1) !== `${DIFF_TREE_SENTINEL}\n`) {
    throw new HookBlocked('unexpected raw diff output');
  }
  let currentIndex = -1;
  let current: TreeEntry[] | undefined;
  for (let index = 0; index < fields.length - 1; index += 1) {
    const field = fields[index]!;
    if (!field.startsWith(':')) {
      if (currentIndex >= 0 && field === commits[currentIndex]) {
        current = byCommit.get(field)!;
        continue;
      }
      if (currentIndex + 1 < commits.length && field === commits[currentIndex + 1]) {
        currentIndex += 1;
        current = byCommit.get(field)!;
        continue;
      }
      throw new HookBlocked('unexpected raw diff output');
    }
    if (current === undefined) throw new HookBlocked('unexpected raw diff output');
    const { mode, objectId } = parseRawDiffHeader(field);
    const entryPath = fields[index + 1];
    if (entryPath === undefined || index + 1 >= fields.length - 1) {
      throw new HookBlocked('unexpected raw diff output');
    }
    current.push({ path: entryPath, mode, objectId });
    index += 1;
  }
  if (currentIndex !== commits.length - 1) throw new HookBlocked('unexpected raw diff output');
  return byCommit;
}

/** Reads changed entries for all commits in one `git diff-tree --stdin --always` call. */
function readCommitEntries(commits: readonly string[]): ReadonlyMap<string, readonly TreeEntry[]> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const commit of commits) {
    if (!OBJECT_ID.test(commit)) throw new HookBlocked('commit id not in its form');
    if (!seen.has(commit)) {
      seen.add(commit);
      unique.push(commit);
    }
  }
  if (unique.length === 0) return new Map();
  const result = runProcess(
    'git',
    ['diff-tree', '--stdin', '--always', '-r', '--root', '-m', ...CHANGED_ENTRIES],
    `${unique.join('\n')}\n${DIFF_TREE_SENTINEL}\n`,
  );
  if (result.status !== 0) throw new HookBlocked(`git diff-tree failed (exit ${result.status})`);
  return parseBatchedDiffEntries(unique, result.stdout.toString('utf8'));
}

/** Collects blob OIDs for entries, checking non-submodule entries fail closed before batching. */
function collectBlobIds(
  entries: readonly { readonly entry: TreeEntry; readonly context: string }[],
) {
  const ids: string[] = [];
  for (const { entry, context } of entries) {
    if (entry.mode === SUBMODULE_MODE) continue;
    if (!OBJECT_ID.test(entry.objectId) || ZERO_OBJECT_ID.test(entry.objectId)) {
      throw new HookBlocked(`file entry without content${context}`);
    }
    ids.push(entry.objectId);
  }
  return ids;
}

/** Check the file name and the complete blob, including binary files and merge resolutions. */
function checkEntry(
  searchList: SearchList,
  entry: TreeEntry,
  context: string,
  gitleaks: GitleaksBatch,
  blobs: ReadonlyMap<string, Buffer>,
): Finding[] {
  const findings = scanText(searchList, entry.path, `file name${context}`, entry.path);
  gitleaks.add(entry.path, `file name${context}`, entry.path);
  if (entry.mode === SUBMODULE_MODE) return findings;
  if (!OBJECT_ID.test(entry.objectId) || ZERO_OBJECT_ID.test(entry.objectId)) {
    throw new HookBlocked(`file entry without content${context}`);
  }
  // Every blob goes to gitleaks: patches omit binary files, `-diff` files and merge resolutions.
  const content = blobs.get(entry.objectId);
  if (content === undefined) throw new HookBlocked(`file entry without content${context}`);
  findings.push(
    ...scanBlob(searchList, content.toString('utf8'), `file${context}`, entry.path, entry.mode),
  );
  gitleaks.add(content, `file${context}`, entry.path);
  return findings;
}

/** pre-commit and pre-merge-commit: gitleaks over the staged changes, then every staged file. */
export function checkStagedChanges(searchList: SearchList): Finding[] {
  const findings = scanStagedWithGitleaks();
  const gitleaks = new GitleaksBatch();
  const entries = parseRawEntries(gitText(['diff', '--cached', ...CHANGED_ENTRIES]));
  const blobs = readBlobs(collectBlobIds(entries.map((entry) => ({ entry, context: '' }))));
  for (const entry of entries) findings.push(...checkEntry(searchList, entry, '', gitleaks, blobs));
  findings.push(...gitleaks.scan());
  return findings;
}

/** commit-msg: the whole file, because text after a scissors line survives some cleanup modes. */
export function checkMessageText(searchList: SearchList, message: string): Finding[] {
  const gitleaks = new GitleaksBatch();
  gitleaks.add(message, 'commit message');
  return [...scanText(searchList, message, 'commit message'), ...gitleaks.scan()];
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
  prepare?(commits: readonly string[], meta: ReadonlyMap<string, CommitMeta>): void;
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
  private meta: ReadonlyMap<string, CommitMeta> = new Map();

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

  prepare(_commits: readonly string[], meta: ReadonlyMap<string, CommitMeta>): void {
    this.meta = meta;
  }

  check(commit: string, label: string, gitleaks: GitleaksBatch): Finding[] {
    // Both fields kept apart, empty values included.
    const fields =
      this.meta.get(commit)?.emails ??
      gitText(['log', '-1', '--format=%ae%x00%ce', commit])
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
const STORE_ENTRY_NAME = /^[0-9a-f]{64}$/;

interface RawTreeEntry {
  readonly mode: string;
  readonly name: string;
  readonly objectId: string;
}

/** Parses a raw Git tree object (`<mode> <name>\0<raw-hash>`), blocking on any malformed bytes. */
function parseRawTree(bytes: Buffer, hashBytes: number): RawTreeEntry[] {
  const entries: RawTreeEntry[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const sp = bytes.indexOf(0x20, offset);
    const nul = sp === -1 ? -1 : bytes.indexOf(0x00, sp + 1);
    if (sp <= offset || nul <= sp + 1 || nul + 1 + hashBytes > bytes.length) {
      throw new HookBlocked('unexpected git tree object');
    }
    entries.push({
      mode: bytes.subarray(offset, sp).toString('utf8'),
      name: bytes.subarray(sp + 1, nul).toString('utf8'),
      objectId: bytes.subarray(nul + 1, nul + 1 + hashBytes).toString('hex'),
    });
    offset = nul + 1 + hashBytes;
  }
  return entries;
}

/**
 * A commit of a record ref is in its store's form: a tree, at most one parent, the stores' fixed
 * identity as author and committer, exactly the store's message, and a tree of regular blobs, each
 * named by the SHA-256 of its bytes. Its content is scanned like every other commit's.
 */
class RecordCommitCheck implements CommitCheck {
  private readonly ref: string;
  private readonly message: string;
  private readonly valid = new Map<string, boolean>();

  constructor(ref: string, message: string) {
    this.ref = ref;
    this.message = message;
  }

  prepare(commits: readonly string[]): void {
    const commitTexts = readCommits(commits);
    const treeByCommit = new Map<string, string>();
    const named = (line: string | undefined, name: string, form: RegExp) =>
      line !== undefined && line.startsWith(`${name} `) && form.test(line.slice(name.length + 1));
    for (const commit of commits) {
      const raw = commitTexts.get(commit)!;
      const end = raw.indexOf('\n\n');
      const headers = end < 0 ? [] : raw.slice(0, end).split('\n');
      const people = named(headers[1], 'parent', OBJECT_ID) ? headers.slice(2) : headers.slice(1);
      const headersValid =
        end >= 0 &&
        raw.slice(end + 2) === `${this.message}\n` &&
        named(headers[0], 'tree', OBJECT_ID) &&
        people.length === 2 &&
        named(people[0], 'author', STORE_SIGNATURE) &&
        named(people[1], 'committer', STORE_SIGNATURE);
      if (headersValid) {
        treeByCommit.set(commit, headers[0]!.slice(5));
      } else {
        this.valid.set(commit, false);
      }
    }
    const treeObjects = catFileBatch([...treeByCommit.values()]);
    const entriesByCommit = new Map<string, readonly RawTreeEntry[]>();
    const blobIds: string[] = [];
    for (const [commit, treeId] of treeByCommit) {
      const treeObject = treeObjects.get(treeId);
      if (!treeObject || treeObject.type !== 'tree') {
        this.valid.set(commit, false);
        continue;
      }
      const entries = parseRawTree(treeObject.body, treeId.length / 2);
      if (!entries.every((entry) => entry.mode === '100644' && STORE_ENTRY_NAME.test(entry.name))) {
        this.valid.set(commit, false);
        continue;
      }
      entriesByCommit.set(commit, entries);
      for (const entry of entries) blobIds.push(entry.objectId);
    }
    const blobObjects = catFileBatch(blobIds);
    for (const [commit, entries] of entriesByCommit) {
      const allValid = entries.every((entry) => {
        const blob = blobObjects.get(entry.objectId);
        if (!blob || blob.type !== 'blob') return false;
        return createHash('sha256').update(blob.body).digest('hex') === entry.name;
      });
      this.valid.set(commit, allValid);
    }
  }

  check(commit: string, label: string, gitleaks: GitleaksBatch): Finding[] {
    if (!this.valid.has(commit)) this.prepare([commit]);
    gitleaks.add(`${STORE_NAME} ${STORE_ADDRESS}`, `author or committer of ${label}`);
    if (this.valid.get(commit) === true) return [];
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

// Keep gitleaks `--log-opts` well below Windows' 32,767-character CreateProcess command-line cap.
const MAX_GITLEAKS_LOG_OPTS = 16_000;

/** Runs `git rev-list` passing revisions on stdin so argument length never limits the walk. */
function revList(args: readonly string[], revisions: readonly string[]): string[] {
  if (revisions.length === 0) return [];
  if (revisions.some((item) => item === '' || item.startsWith('-') || /[\r\n]/.test(item))) {
    throw new HookBlocked('revision not in its form');
  }
  const result = runProcess('git', ['rev-list', ...args, '--stdin'], `${revisions.join('\n')}\n`);
  if (result.status !== 0) throw new HookBlocked(`git rev-list failed (exit ${result.status})`);
  return result.stdout.toString('utf8').split(/\r?\n/).filter(Boolean);
}

/** Blocks unless the short gitleaks range resolves to the exact same commit set as the full list. */
export function assertSameCommitSet(
  fullCommits: readonly string[],
  shortCommits: readonly string[],
): void {
  const fullSet = new Set(fullCommits);
  const shortSet = new Set(shortCommits);
  if (
    fullSet.size !== fullCommits.length ||
    shortSet.size !== shortCommits.length ||
    fullSet.size !== shortSet.size
  ) {
    throw new HookBlocked('short commit range for gitleaks does not match the full commit set');
  }
  for (const commit of fullSet) {
    if (!shortSet.has(commit)) {
      throw new HookBlocked('short commit range for gitleaks does not match the full commit set');
    }
  }
}

/**
 * Replaces a long new-ref exclusion list (`tip ^known1 ^known2 ...`) with the equivalent boundary
 * form (`tip ^boundary1 ...`), proves set equality with `git rev-list --stdin`, and refuses
 * fail-closed if even the short form exceeds `MAX_GITLEAKS_LOG_OPTS`.
 */
function shortGitleaksRange(
  range: readonly string[],
  fullCommits: readonly string[],
): readonly string[] {
  const tip = range[0];
  const isNewRefRange =
    tip !== undefined &&
    OBJECT_ID.test(tip) &&
    range.length > 1 &&
    range.slice(1).every((item) => item.startsWith('^') && OBJECT_ID.test(item.slice(1)));
  let gitleaksRange: readonly string[];
  if (isNewRefRange) {
    const lines = revList(['--boundary'], range);
    const included: string[] = [];
    const boundaries: string[] = [];
    const seenBoundaries = new Set<string>();
    for (const line of lines) {
      if (line.startsWith('-')) {
        const boundary = line.slice(1);
        if (!OBJECT_ID.test(boundary)) {
          throw new HookBlocked('unexpected boundary commit from git rev-list');
        }
        if (!seenBoundaries.has(boundary)) {
          seenBoundaries.add(boundary);
          boundaries.push(boundary);
        }
      } else {
        included.push(line);
      }
    }
    gitleaksRange = [tip, ...boundaries.map((commit) => `^${commit}`)];
    assertSameCommitSet(fullCommits, included);
    assertSameCommitSet(fullCommits, revList([], gitleaksRange));
  } else {
    gitleaksRange = range;
  }
  if (gitleaksRange.join(' ').length > MAX_GITLEAKS_LOG_OPTS) {
    throw new HookBlocked(
      'commit boundary for gitleaks is too long to pass safely; push fewer merged branches at once',
    );
  }
  return gitleaksRange;
}

function checkCommitRange(
  searchList: SearchList,
  range: readonly string[],
  identity: CommitCheck = new IdentityCheck(searchList),
): Finding[] {
  const commits = revList([], range);
  if (commits.length === 0) return [];
  const metaByCommit = readCommitMeta(commits);
  const entriesByCommit = readCommitEntries(commits);
  identity.prepare?.(commits, metaByCommit);
  const memory = new ScanMemory();
  const planned = commits.map((commit) => {
    const label = commit.slice(0, 12);
    const freshEntries = (entriesByCommit.get(commit) ?? []).filter((entry) => memory.isNew(entry));
    return { commit, label, freshEntries };
  });
  const blobs = readBlobs(
    collectBlobIds(
      planned.flatMap(({ label, freshEntries }) =>
        freshEntries.map((entry) => ({ entry, context: ` @${label}` })),
      ),
    ),
  );
  const gitleaks = new GitleaksBatch();
  const findings: Finding[] = [];
  for (const { commit, label, freshEntries } of planned) {
    const message = metaByCommit.get(commit)!.message;
    gitleaks.add(message, `message of ${label}`);
    findings.push(
      ...scanText(searchList, message, `message of ${label}`),
      ...identity.check(commit, label, gitleaks),
    );
    for (const entry of freshEntries) {
      findings.push(...checkEntry(searchList, entry, ` @${label}`, gitleaks, blobs));
    }
  }
  findings.push(...gitleaks.scan());
  findings.push(...scanCommitsWithGitleaks(shortGitleaksRange(range, commits)));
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
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const line of advertised.split(/\r?\n/)) {
    const [objectId = '', ref = ''] = line.split('\t');
    if (ref.startsWith(RECORD_NAMESPACE)) continue;
    if (OBJECT_ID.test(objectId) && !seen.has(objectId)) {
      seen.add(objectId);
      candidates.push(objectId);
    }
  }
  if (candidates.length === 0) return [];
  const check = runProcess(
    'git',
    ['cat-file', '--batch-check=%(objecttype)'],
    `${candidates.map((id) => `${id}^{commit}`).join('\n')}\n`,
  );
  if (check.status !== 0) {
    throw new HookBlocked(`git cat-file failed (exit ${check.status})`);
  }
  const types = check.stdout.toString('utf8').split(/\r?\n/);
  if (types.length !== candidates.length + 1 || types[candidates.length] !== '') {
    throw new HookBlocked('unexpected git cat-file --batch-check output');
  }
  return candidates.filter((_, index) => types[index] === 'commit');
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
function rawParentsFromCommit(raw: string): string[] {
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
  const commits = revList(['--topo-order'], range);
  if (commits[0] !== tip) return false;
  const texts = readCommits(commits);
  return commits.every((commit, index) => {
    const parents = rawParentsFromCommit(texts.get(commit)!);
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
export function checkPush(searchList: SearchList, destination: string, input: string): Finding[] {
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
    findings.push(...checkCommitRange(searchList, range, identity));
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
