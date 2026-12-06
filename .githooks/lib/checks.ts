// What each hook checks. Every function returns findings; preconditions that fail throw
// HookBlocked. File content is read by object id, so a path never needs quoting or parsing.
import { GitleaksBatch, scanCommitsWithGitleaks, scanStagedWithGitleaks } from './gitleaks.ts';
import { HookBlocked, gitBytes, gitConfigValue, gitSucceeds, gitText } from './process.ts';
import { scanText, type Finding, type SearchList } from './search-list.ts';

const ZERO_OBJECT_ID = /^0+$/;
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SUBMODULE_MODE = '160000';
// GitHub's form: optional account id and plus sign, then the login (letters, digits, hyphens).
const NOREPLY_ADDRESS = /^(?:[0-9]+\+)?[a-z0-9][a-z0-9-]{0,38}@users\.noreply\.github\.com$/i;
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

/**
 * Checks a file name and its content against the search list and queues both for gitleaks, which
 * never sees names itself.
 */
function checkEntry(
  searchList: SearchList,
  entry: TreeEntry,
  context: string,
  gitleaks: GitleaksBatch,
): Finding[] {
  const findings = scanText(searchList, entry.path, `file name${context}`, entry.path);
  gitleaks.add(entry.path, `file name${context}`, entry.path);
  if (entry.mode === SUBMODULE_MODE) return findings;
  if (!OBJECT_ID.test(entry.objectId) || ZERO_OBJECT_ID.test(entry.objectId)) {
    throw new HookBlocked(`file entry without content${context}`);
  }
  // Every blob goes to gitleaks: patches omit binary files, `-diff` files and merge resolutions.
  const content = gitBytes(['cat-file', 'blob', entry.objectId]);
  findings.push(...scanText(searchList, content.toString('utf8'), `file${context}`, entry.path));
  gitleaks.add(content, `file${context}`, entry.path);
  return findings;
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

/** The message without GitHub's squash suffix on line 1; any other message comes back unchanged. */
function withoutSquashSuffix(message: string): string {
  const lineEnd = message.search(/\r?\n/);
  const subject = lineEnd === -1 ? message : message.slice(0, lineEnd);
  const suffix = SQUASH_SUFFIX.exec(subject);
  if (!suffix) return message;
  return subject.slice(0, suffix.index) + message.slice(subject.length);
}

/**
 * A commit message against the search list. Rules of the pull request number class read it
 * without the squash suffix of line 1; every other rule reads the message as it is.
 */
export function scanCommitMessage(
  searchList: SearchList,
  message: string,
  place: string,
): Finding[] {
  const isNumberRule = (rule: SearchList['rules'][number]) =>
    rule.ruleClass === PULL_REQUEST_NUMBER_CLASS;
  const otherRules = { ...searchList, rules: searchList.rules.filter((r) => !isNumberRule(r)) };
  const numberRules = { ...searchList, rules: searchList.rules.filter(isNumberRule) };
  return [
    ...scanText(otherRules, message, place),
    ...scanText(numberRules, withoutSquashSuffix(message), place),
  ];
}

/** commit-msg: the whole file, because text after a scissors line survives some cleanup modes. */
export function checkMessageText(searchList: SearchList, message: string): Finding[] {
  const gitleaks = new GitleaksBatch();
  gitleaks.add(message, 'commit message');
  return [...scanCommitMessage(searchList, message, 'commit message'), ...gitleaks.scan()];
}

function isAllowedAddress(address: string): boolean {
  return NOREPLY_ADDRESS.test(address) || address.toLowerCase() === GITHUB_SERVICE_ADDRESS;
}

/**
 * Author and committer address: each must be a GitHub `noreply` address (or GitHub's service
 * address), and each is scanned like any text. The author's own configured address carries the
 * account login and id, which identity metadata may show; for that one address the private rules
 * are skipped, the general rules and gitleaks still apply.
 */
class IdentityCheck {
  private readonly searchList: SearchList;
  private readonly generalOnly: SearchList;
  private readonly ownAddress: string | undefined;

  constructor(searchList: SearchList) {
    this.searchList = searchList;
    this.generalOnly = {
      ...searchList,
      rules: searchList.rules.filter((rule) => rule.kind === 'general'),
    };
    this.ownAddress = gitConfigValue('user.email')?.toLowerCase();
  }

  check(commit: string, label: string, gitleaks: GitleaksBatch): Finding[] {
    // Both fields kept apart, empty values included.
    const fields = gitText(['log', '-1', '--format=%ae%x00%ce', commit])
      .replace(/\r?\n$/, '')
      .split('\0');
    const findings: Finding[] = [];
    if (fields.length !== 2 || !fields.every(isAllowedAddress)) {
      findings.push({
        list: 'identity',
        rule: 'rule noreply-address',
        ruleClass: 'S0',
        place: `author or committer of ${label}`,
      });
    }
    for (const address of fields) {
      const place = `author or committer address of ${label}`;
      const list = address.toLowerCase() === this.ownAddress ? this.generalOnly : this.searchList;
      findings.push(...scanText(list, address, place));
      gitleaks.add(address, place);
    }
    return findings;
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
  identity: IdentityCheck,
  gitleaks: GitleaksBatch,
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
      findings.push(...checkEntry(searchList, entry, ` @${label}`, gitleaks));
    }
  }
  return findings;
}

function checkCommitRange(searchList: SearchList, range: readonly string[]): Finding[] {
  const commits = gitText(['rev-list', ...range])
    .split(/\r?\n/)
    .filter(Boolean);
  const memory = new ScanMemory();
  const identity = new IdentityCheck(searchList);
  const gitleaks = new GitleaksBatch();
  const findings = commits.flatMap((commit) =>
    checkCommit(searchList, commit, memory, identity, gitleaks),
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
 * Commits the push destination itself advertises and that exist here. Local remote-tracking refs
 * prove nothing about the destination (a different push URL, stale refs).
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
    const objectId = line.split('\t')[0] ?? '';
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

/**
 * pre-push: ref names, push rules, and every commit the destination does not have yet. For a new
 * and an existing branch alike, commits reachable from any ref the destination advertises are
 * left out, so a merged `main` is not scanned again in every push.
 */
export function checkPush(searchList: SearchList, destination: string, input: string): Finding[] {
  const findings: Finding[] = [];
  let knownCommits: string[] | undefined;
  for (const update of parsePushUpdates(input)) {
    findings.push(...checkRefNames(searchList, update));
    const refusal = refusedUpdate(update);
    if (refusal) {
      findings.push(refusal);
      continue;
    }
    if (ZERO_OBJECT_ID.test(update.localObjectId)) continue; // deletion: nothing is sent
    knownCommits ??= commitsKnownToDestination(destination);
    const range = [update.localObjectId, ...knownCommits.map((commit) => `^${commit}`)];
    if (!ZERO_OBJECT_ID.test(update.remoteObjectId)) range.push(`^${update.remoteObjectId}`);
    findings.push(...checkCommitRange(searchList, range));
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
