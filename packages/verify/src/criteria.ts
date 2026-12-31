import { isUtf8 } from 'node:buffer';
import { refsCollide } from '@temrax/schema/config';
import { parseDeliveryProof, validProofPath, type DeliveryProof } from '@temrax/schema/governance';
import { addToStore } from './digest-store.ts';
import { hasFixedSecret } from '@temrax/schema/json-text';
import { canonicalJson, sha256 } from './canonical.ts';
import {
  blobBytes,
  commitContents,
  fileBlob,
  gitText,
  objectIdPattern,
  runGit,
  type GitRepository,
} from './git.ts';
import { VerifyRefusal } from './refusal.ts';

export interface Criterion {
  readonly id: string;
  readonly in: string | null;
  readonly text: string | null;
  readonly expected: string | null;
  readonly state: 'asked' | 'open' | 'dropped';
  readonly reason: string | null;
  readonly named: 'before' | 'after';
  readonly changed: { readonly in: string | null; readonly expected: string } | null;
}

export interface CriteriaReading {
  /** An incomplete history needs its missing commits. No withdrawal can settle it. */
  readonly complete: boolean;
  readonly criteria: readonly Criterion[];
  readonly none: string | null;
  readonly unreadable: readonly { readonly id: string; readonly line: string }[];
}

// The CLI supplies observations. Verification has no dependency on the CLI.
export interface ReportedName {
  readonly name: string;
  readonly seen: readonly string[];
  readonly withheld: null | 'too_long' | 'not_plain' | 'secret';
}
export interface Reported {
  readonly problem: null | 'too_many' | 'unreadable_values';
  readonly names: readonly ReportedName[];
}
const openReasons = [
  'not_reported',
  'fixed_value',
  'line_not_added',
  'named_twice',
  'reserved_name',
  'too_long',
  'not_plain',
  'secret',
  'too_many',
  'unreadable_values',
] as const;
export type OpenReason = (typeof openReasons)[number];
const reasonCodes = new Set<string>(openReasons);
export type Judged =
  | { readonly state: 'proven' }
  | { readonly state: 'open'; readonly reason: OpenReason }
  | { readonly state: 'differs'; readonly observed: string };

/** Judge reported values. The caller checks file criteria (`in`) with lineIsNew instead. */
export function judgeValue(
  criterion: Criterion,
  reported: readonly Reported[],
  reserved: ReadonlySet<string>,
): Judged {
  if (reserved.has(criterion.id)) return { state: 'open', reason: 'reserved_name' };
  if (criterion.state !== 'asked' || criterion.expected === null)
    return {
      state: 'open',
      reason: criterion.reason === 'named_twice' ? 'named_twice' : 'not_reported',
    };
  let missing: OpenReason | null = null;
  let matched = false;
  for (const { problem, names } of reported) {
    missing ??= problem;
    for (const { name, seen, withheld } of names) {
      if (name !== criterion.id) continue;
      missing ??= withheld;
      for (const observed of seen) {
        if (observed !== criterion.expected) return { state: 'differs', observed };
        matched = true;
      }
    }
  }
  if (missing) return { state: 'open', reason: missing };
  return matched ? { state: 'proven' } : { state: 'open', reason: 'not_reported' };
}

/** Replaying the same order in a different commit history keeps the same review input. */
export function criteriaDigest({ criteria }: CriteriaReading): string | null {
  if (!criteria.length) return null;
  const entries = criteria.map(({ id, in: file, text, expected, state, reason }) => ({
    id,
    in: file,
    text,
    expected,
    state,
    reason,
  }));
  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sha256(canonicalJson(entries));
}

function requireId(id: string) {
  if (!objectIdPattern.test(id)) throw new VerifyRefusal('git_failed');
}

export async function lineIsNew(
  target: GitRepository,
  main: string,
  delivered: string,
  path: string,
  line: string,
): Promise<boolean> {
  requireId(main);
  requireId(delivered);
  const expected = line.trim();
  if (!expected || !validProofPath(path)) return false;
  const contains = async (blob: string) => {
    const bytes = await blobBytes(target, blob);
    if (!isUtf8(bytes) || bytes.includes(0)) return null;
    return bytes
      .toString('utf8')
      .split('\n')
      .some((row) => row.trim() === expected);
  };
  const current = await fileBlob(target, delivered, path);
  if (!current || !(await contains(current))) return false;
  const old = await fileBlob(target, main, path);
  if (old !== null) return (await contains(old)) === false;
  // A missing object, link or submodule is not an absent path.
  return (await gitText(target, ['ls-tree', '-z', '--full-tree', main, '--', path])) === '';
}

const activeLimit = 50;
const totalLimit = 250;
const fieldLimit = 200;
const unsafe = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;
const validField = (s: string) => s.length > 0 && Array.from(s).length <= fieldLimit;
type Statement = Pick<Criterion, 'id' | 'state' | 'text' | 'expected' | 'in' | 'reason'>;
type Problem = CriteriaReading['unreadable'][number];

/** Diagnostics include package prefixes. Leave indentation intact. */
function displayLine(line: string): string {
  if (hasFixedSecret([line])) return '[hidden]';
  const indent = /^[\p{Zs}\t]*/u.exec(line)![0];
  return indent + line.slice(indent.length).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, '�');
}

function unreadable(line: string): Problem {
  return { id: 'line-' + sha256(line).slice(0, 8), line: displayLine(line) };
}

// A subject or a squash bullet may put the package before a clear declaration.
// Stop at the first one so its description can itself mention another criterion.
const packagePrefix =
  /^[^`">]*?[ \t](?=Criterion[ \t]+(?:none[ \t]*:|[^\s:]+[ \t]+(?:open|dropped)[ \t]*:|[^\s:]+(?:[ \t]+in [^:]+)?[ \t]*:.* => ))/su;
const startsCriterion = /^criterion(?=[\s:])/iu;

function parseLine(raw: string, subject: boolean): Statement | Problem | { none: string } | null {
  const bodyLine = raw.replace(/^[\p{Zs}\t\ufeff]*/u, '').replace(/\r$/u, '');
  const content = bodyLine.replace(/^[-*][\p{Zs}\t]+/u, '');
  const prefixed = (subject || content !== bodyLine) && !startsCriterion.test(content);
  const line = prefixed ? content.replace(packagePrefix, '') : content;
  if (!startsCriterion.test(line)) return null;
  const lead = line.slice('criterion'.length).trimStart();
  if (!/^(?:[^\s:]+(?:\s+(?:open|dropped|in [^:]+))?)?\s*:/iu.test(lead) && !line.includes(' => '))
    return null;
  if (unsafe.test(line) || hasFixedSecret([line])) return unreadable(line);
  const parts = /^Criterion ([a-z][a-z0-9_-]{0,63})(?: (open|dropped)| in ([^:]+))?:( .*)$/u.exec(
    line,
  );
  if (!parts) return unreadable(line);
  const [, id, action, file, rest = ''] = parts;
  const body = rest.trim();
  if (id === 'none') {
    if (action || file || body.includes('=>') || !validField(body)) return unreadable(line);
    return { none: body };
  }
  if (action === 'open' || action === 'dropped') {
    if (!validField(body)) return unreadable(line);
    const reason = reasonCodes.has(body) ? JSON.stringify(body) : body;
    return { id: id!, state: action, reason, text: null, in: null, expected: null };
  }
  const split = rest.indexOf(' => ');
  if (split === -1 || (file !== undefined && !validProofPath(file))) return unreadable(line);
  const text = rest.slice(0, split).trim();
  const expected = rest.slice(split + 4).trim();
  if (!validField(text) || !validField(expected)) return unreadable(line);
  return { id: id!, state: 'asked', in: file ?? null, text, expected, reason: null };
}

/** What had changed on the branch: nothing, the plan alone, or anything else. */
type Begun = 'nothing' | 'plan' | 'work';

interface Revision {
  readonly id: string;
  readonly parents: readonly string[];
  readonly begun: Begun;
  readonly lines: readonly string[];
}

// The files that `temrax-spec` and `temrax-define` write. Anything else, also in that folder, is work.
const planFile = /^docs\/plan\/(?:PLAN|SOURCE(?:-\d+)?|M\d+)\.md$/u;
const planEntry = /^:(?:000000|100644) (?:000000|100644) [0-9a-f]+ [0-9a-f]+ [ADM]$/u;

/** Whether two commits differ in ordinary plan files alone. A renamed file counts at both of its paths. */
async function onlyPlanDiffers(target: GitRepository, from: string, to: string): Promise<boolean> {
  const options = [
    '-r',
    '-z',
    '--raw',
    '--no-renames',
    '--no-ext-diff',
    '--ignore-submodules=none',
  ];
  const { code, stdout } = await runGit(target, ['diff-tree', ...options, from, to]);
  if (code !== 0) throw new VerifyRefusal('git_failed');
  // Every byte keeps a character of its own, so a name in another encoding is no plan file either.
  const fields = stdout.toString('latin1').split('\0').slice(0, -1);
  return (
    fields.length > 0 &&
    fields.every((field, index) => (index % 2 === 0 ? planEntry : planFile).test(field))
  );
}

/** A shallow boundary is visible only in the raw object, even with --parents. */
function revisionText(id: string, parents: readonly string[], bytes: Buffer) {
  const boundary = bytes.indexOf('\n\n');
  const header = bytes.subarray(0, boundary).toString('utf8');
  const actual = Array.from(header.matchAll(/^parent ([0-9a-f]+)$/gmu), (m) => m[1]);
  const complete = actual.join(' ') === parents.join(' ');
  if (boundary < 0 || !isUtf8(bytes) || /^encoding (?!utf-?8$)/imu.test(header))
    return { complete, lines: ['Criterion: unreadable commit ' + id] };
  return {
    complete,
    lines: bytes
      .subarray(boundary + 2)
      .toString('utf8')
      .split('\n'),
  };
}

/** Walk children before parents. A cut can hide on the common side, even
 * behind a merge. Keep only main..head and apparent roots for the batch.
 * The raw parent headers tell us whether each root is genuine. */
async function history(target: GitRepository, main: string, head: string) {
  requireId(main);
  requireId(head);
  const shallow = (await gitText(target, ['rev-parse', '--is-shallow-repository'])).trim();
  if (shallow !== 'true' && shallow !== 'false') throw new VerifyRefusal('git_failed');
  // A complete repository lets Git exclude old main history before listing.
  const range = shallow === 'true' ? [main, head] : [main + '..' + head];
  const list = await gitText(target, ['rev-list', '--topo-order', '--parents', ...range]);
  const onMain = new Set([main]);
  const rows = [];
  for (const row of list.trim().split('\n')) {
    if (!row) continue;
    const [id, ...parents] = row.split(' ');
    if (!id) throw new VerifyRefusal('git_failed');
    const feature = !onMain.delete(id);
    if (!feature) for (const parent of parents) onMain.add(parent);
    if (feature || parents.length === 0) rows.push({ id, parents, feature });
  }
  rows.reverse();
  const raw = await commitContents(
    target,
    rows.flatMap(({ id, parents }) => [id, ...parents]),
  );
  const begun = new Map<string, Begun>();
  const tree = (id: string) =>
    raw
      .get(id)!
      .subarray(0, 5 + id.length)
      .toString('ascii');
  const revisions: Revision[] = [];
  let complete = true;
  for (const { id, parents, feature } of rows) {
    const text = revisionText(id, parents, raw.get(id)!);
    if (!text.complete) complete = false;
    if (!feature) continue;
    const before = parents.map((parent) => begun.get(parent) ?? 'nothing');
    let now: Begun = before.includes('plan') ? 'plan' : 'nothing';
    if (parents.length === 0 || before.includes('work')) now = 'work';
    else if (parents.length === 1 && tree(id) !== tree(parents[0]!))
      now = (await onlyPlanDiffers(target, parents[0]!, id)) ? 'plan' : 'work';
    begun.set(id, now);
    revisions.push({ id, parents, begun: now, lines: text.lines });
  }
  return { revisions, complete };
}

interface Mention {
  readonly commit: string;
  readonly line: string;
  readonly begun: Begun;
  readonly statement: Statement;
  readonly firstAsk: boolean;
}
interface Order {
  readonly byName: Map<string, Mention[]>;
  readonly bad: Map<string, Problem>;
  readonly damaged: Map<string, string[]>;
  none: string | null;
}

/** A withdrawal has meaning only for an attempt in this commit or its ancestors. */
function collect(revisions: readonly Revision[]): Order {
  const order: Order = { byName: new Map(), bad: new Map(), damaged: new Map(), none: null };
  const known = new Map<string, Set<string>>();
  const uses = new Map<string, number>();
  for (const revision of revisions)
    for (const parent of revision.parents) uses.set(parent, (uses.get(parent) ?? 0) + 1);
  for (const revision of revisions) {
    const names = new Set<string>();
    for (const parent of revision.parents) {
      for (const name of known.get(parent) ?? []) names.add(name);
      const left = uses.get(parent)! - 1;
      uses.set(parent, left);
      if (!left) known.delete(parent);
    }
    const mentions: Mention[] = [];
    for (const [index, raw] of revision.lines.entries()) {
      const entry = parseLine(raw, index === 0);
      if (!entry) continue;
      if ('none' in entry) {
        order.none = entry.none;
        continue;
      }
      if ('line' in entry) {
        order.bad.set(entry.id, entry);
        const ids = order.damaged.get(revision.id) ?? [];
        ids.push(entry.id);
        order.damaged.set(revision.id, ids);
        names.add(entry.id);
      } else {
        if (entry.state !== 'dropped') names.add(entry.id);
        mentions.push({
          commit: revision.id,
          line: raw.replace(/\r$/u, ''),
          begun: revision.begun,
          statement: entry,
          firstAsk: entry.state === 'asked' && !names.has('ask:' + entry.id),
        });
      }
    }
    known.set(revision.id, names);
    for (const mention of mentions) {
      const { id } = mention.statement;
      if (!names.has(id)) continue;
      if (mention.firstAsk) names.add('ask:' + id);
      const list = order.byName.get(id) ?? [];
      list.push(mention);
      order.byName.set(id, list);
    }
  }
  return order;
}

/** Propagate replacements backwards. A sibling branch cannot replace a statement.
 * Multiple lines in one squash have the same priority, regardless of their order. */
function latestMentions(revisions: readonly Revision[], order: Order) {
  const byCommit = new Map<string, Mention[]>();
  for (const mentions of order.byName.values())
    for (const m of mentions) {
      const list = byCommit.get(m.commit) ?? [];
      list.push(m);
      byCommit.set(m.commit, list);
    }
  const replaced = new Map<string, Set<string>>();
  const latest = new Set<Mention>();
  const lastAsks = new Set<Mention>();
  const unresolved = new Set<string>();
  for (const { id, parents } of revisions.toReversed()) {
    const later = replaced.get(id) ?? new Set<string>();
    replaced.delete(id);
    const own = byCommit.get(id) ?? [];
    for (const m of own) {
      const { id, state } = m.statement;
      if (!later.has(id)) latest.add(m);
      if (state === 'asked' && !later.has('ask:' + id)) lastAsks.add(m);
    }
    for (const m of own) {
      later.add(m.statement.id);
      if (m.statement.state === 'asked') later.add('ask:' + m.statement.id);
      if (m.statement.state === 'dropped') later.add('drop:' + m.statement.id);
    }
    for (const problem of order.damaged.get(id) ?? []) {
      if (!later.has('drop:' + problem)) unresolved.add(problem);
    }
    for (const parent of parents) {
      const seen = replaced.get(parent) ?? new Set<string>();
      for (const name of later) seen.add(name);
      replaced.set(parent, seen);
    }
  }
  return { latest, lastAsks, unresolved };
}

/** Peers have no temporal order. Only their content can decide a tie. */
function select(mentions: readonly Mention[]): Statement | undefined {
  let selected: Statement | undefined;
  let key: string | undefined;
  for (const { statement } of mentions) {
    const candidate = canonicalJson(statement);
    if (key === undefined || candidate < key) {
      selected = statement;
      key = candidate;
    }
  }
  return selected;
}

function resolve(
  mentions: readonly Mention[],
  tips: readonly Mention[],
  lastAsks: ReadonlySet<Mention>,
  problem?: Problem,
): Criterion {
  const statement = select(tips)!;
  const conflict = tips.some(
    ({ statement: other }) =>
      other.state !== statement.state ||
      other.in !== statement.in ||
      other.expected !== statement.expected,
  );
  const value =
    statement.state === 'asked' ? statement : select(mentions.filter((m) => lastAsks.has(m)));
  const firstAsks = mentions.filter((m) => m.firstAsk);
  const first = select(
    firstAsks.filter(
      ({ statement: initial }) => initial.in !== value?.in || initial.expected !== value?.expected,
    ),
  );
  const named = firstAsks.length ? firstAsks : mentions;
  // A result that is read from the plan is measured there, so for it the plan is the work.
  const inPlan = mentions.some((m) => planFile.test(m.statement.in ?? ''));
  const isBefore = ({ begun }: Mention) => begun === 'nothing' || (begun === 'plan' && !inPlan);
  const changed =
    first && first.expected !== null && value ? { in: first.in, expected: first.expected } : null;
  return {
    ...statement,
    text:
      value?.text ?? (!conflict && statement.state === 'dropped' ? problem?.line : null) ?? null,
    in: value?.in ?? null,
    expected: value?.expected ?? null,
    named: named.some(isBefore) ? 'before' : 'after',
    changed,
    ...(conflict ? ({ state: 'open', reason: 'named_twice' } as const) : {}),
  };
}

/** Optionally report the first surviving valid line per criterion for diagnostics. */
export async function readCriteria(
  target: GitRepository,
  main: string,
  head: string,
  onLine?: (id: string, line: string) => void,
): Promise<CriteriaReading> {
  const { revisions, complete } = await history(target, main, head);
  const order = collect(revisions);
  const { latest, lastAsks, unresolved } = latestMentions(revisions, order);
  const criteria: Criterion[] = [];
  let active = 0;
  for (const [id, mentions] of order.byName) {
    const tips = mentions.filter((m) => latest.has(m));
    const item = resolve(mentions, tips, lastAsks, order.bad.get(id));
    if (item.state !== 'dropped') active++;
    if (criteria.length >= totalLimit || (item.state !== 'dropped' && active > activeLimit)) {
      order.bad.set(id, { id, line: displayLine(mentions.at(-1)!.line) });
      continue;
    }
    if (!unresolved.has(id)) order.bad.delete(id);
    criteria.push(item);
    onLine?.(id, displayLine(tips[0]!.line));
  }
  return {
    complete,
    criteria,
    unreadable: [...order.bad.values()],
    none: active ? null : order.none,
  };
}

export const deliveryProofRef = 'refs/temrax/proofs';

/** Append the canonical blob directly. Writing a new proof never needs to parse the old ones. */
export async function writeDeliveryProof(
  target: GitRepository,
  proof: DeliveryProof,
  taken: readonly string[],
): Promise<void> {
  if (taken.some((ref) => refsCollide(deliveryProofRef, ref)))
    throw new VerifyRefusal('store_conflict');
  const text = canonicalJson(proof);
  parseDeliveryProof(text);
  await addToStore(
    { ...target, ref: deliveryProofRef },
    { texts: [text], message: 'temrax delivery-proof', broken: 'governance_store_broken' },
  );
}
