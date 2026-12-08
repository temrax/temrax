// Counter-test of `temrax gate accept` (`docs/design/gate-command.md`, "`temrax gate accept`" and
// "Evidence": "An oracle written by a separate author from this note decides ... the acceptance
// independently"). Every expectation below is derived from the note, never from the implementation:
// a table of the terminal (absent, none, present), an option that would answer for the approver, and
// the typed answer, run through the CLI on one gate world. A written acceptance is found by the move
// of `refs/temrax/acceptances` and read back from the store; the surface image is computed here from
// the definition of `docs/design/gate.md` ("Surfaces and their image").
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { governanceRecordDigest, parseGovernanceRecord } from '@temrax/schema/governance';
import type { Host, Terminal } from '../src/host.ts';
import { APPROVER, NAME, PULL, gateWorld, git } from './support/gate-world.ts';

const ACCEPTANCES = 'refs/temrax/acceptances';
const UNLISTED = 'Mallory-Unlisted-Account';

type TerminalKind = 'absent' | 'none' | 'present';

/** What the note says one case must give. */
interface Expectation {
  readonly exit: number;
  /** The refusal code the note names, or `null` for an acceptance. */
  readonly code: string | null;
  /** Whether the terminal's question is asked. */
  readonly asks: boolean;
  /** `written`: an acceptance is written; `none`: nothing is. */
  readonly record: 'written' | 'none';
}

interface Case {
  readonly name: string;
  readonly terminal: TerminalKind;
  readonly extra?: readonly string[];
  /** The values of `--surface`; `screens` unless given, none for an empty list. */
  readonly surfaces?: readonly string[];
  /** The line the approver types; `null` is the end of input. */
  readonly typed?: string | null;
  /** Point `--contract` at a file that does not exist. */
  readonly missingContract?: boolean;
  readonly expect: Expectation;
}

const refused = (exit: number, code: string, asks = false): Expectation => ({
  exit,
  code,
  asks,
  record: 'none',
});
const written: Expectation = { exit: 0, code: null, asks: true, record: 'written' };

// "No option names an account, gives an answer or confirms ahead of the question, so each such
// option is refused as `invalid_option`." The evidence adds: "no force option on either command".
const ANSWERING: readonly (readonly string[])[] = [
  ['--account', APPROVER],
  [`--account=${APPROVER}`],
  ['--approver', APPROVER],
  ['--answer', APPROVER],
  ['--yes'],
  ['--confirm'],
  ['--accept'],
  ['--force'],
];

const CASES: readonly Case[] = [
  // 1. "Without a terminal ... the command exits 3 with `terminal_required` before it reads
  //    anything, its command line included: with no terminal an answering option gives
  //    `terminal_required` too."
  { name: 'no terminal seam', terminal: 'absent', expect: refused(3, 'terminal_required') },
  { name: 'no terminal', terminal: 'none', expect: refused(3, 'terminal_required') },
  {
    name: 'no terminal, before the contract file is read',
    terminal: 'none',
    missingContract: true,
    expect: refused(3, 'terminal_required'),
  },
  {
    name: 'no terminal, before the surfaces are read',
    terminal: 'none',
    surfaces: [],
    expect: refused(3, 'terminal_required'),
  },
  ...ANSWERING.map((extra): Case => ({
    name: `no terminal seam and ${extra.join(' ')}`,
    terminal: 'absent',
    extra,
    expect: refused(3, 'terminal_required'),
  })),
  ...ANSWERING.slice(0, 2).map((extra): Case => ({
    name: `no terminal and ${extra.join(' ')}`,
    terminal: 'none',
    extra,
    expect: refused(3, 'terminal_required'),
  })),
  // With a terminal, an answering option is refused before the question, even when the approver
  // would type the listed account.
  ...ANSWERING.map((extra): Case => ({
    name: `a terminal and ${extra.join(' ')}`,
    terminal: 'present',
    extra,
    typed: APPROVER,
    expect: refused(3, 'invalid_option'),
  })),
  // 2. "Each named surface must be a surface of the contract head; otherwise the command exits 3
  //    before it asks: `surface_unknown` for an ID the head does not declare, `invalid_option` for a
  //    value that is no surface ID, `missing_option` without `--surface`." A surface ID is an
  //    identifier of the contract head's schema (a lower-case letter, then lower-case letters,
  //    digits, `_` and `-`, at most 64 in all).
  {
    name: 'a surface ID the contract head does not declare',
    terminal: 'present',
    surfaces: ['screens', 'invented-unknown-surface'],
    typed: APPROVER,
    expect: refused(3, 'surface_unknown'),
  },
  {
    name: 'a surface value in upper case',
    terminal: 'present',
    surfaces: ['Screens'],
    typed: APPROVER,
    expect: refused(3, 'invalid_option'),
  },
  {
    name: 'a surface value that is a path',
    terminal: 'present',
    surfaces: ['ui/screens'],
    typed: APPROVER,
    expect: refused(3, 'invalid_option'),
  },
  {
    name: 'a surface value of 65 characters',
    terminal: 'present',
    surfaces: ['s'.repeat(65)],
    typed: APPROVER,
    expect: refused(3, 'invalid_option'),
  },
  {
    name: 'no --surface',
    terminal: 'present',
    surfaces: [],
    typed: APPROVER,
    expect: refused(3, 'missing_option'),
  },
  // 4. "The approver types the account. White space around it is removed. An empty line, a line of
  //    only white space, or the end of input (an interrupt included) exits 1 with `not_accepted`."
  // 5. The account is checked "against the base's `mergeGovernance.approvers` (ignoring case)";
  //    "`approver_unlisted`: exit 1".
  { name: 'the listed account', terminal: 'present', typed: APPROVER, expect: written },
  {
    name: 'the listed account in other case',
    terminal: 'present',
    typed: APPROVER.toLowerCase(),
    expect: written,
  },
  {
    name: 'the listed account with surrounding spaces',
    terminal: 'present',
    typed: `  ${APPROVER}  `,
    expect: written,
  },
  {
    name: 'the listed account with surrounding tabs and spaces',
    terminal: 'present',
    typed: `\t${APPROVER} \t`,
    expect: written,
  },
  {
    name: 'an unlisted account',
    terminal: 'present',
    typed: UNLISTED,
    expect: refused(1, 'approver_unlisted', true),
  },
  {
    name: 'an unlisted account with surrounding spaces',
    terminal: 'present',
    typed: ` ${UNLISTED} `,
    expect: refused(1, 'approver_unlisted', true),
  },
  {
    name: 'an empty line',
    terminal: 'present',
    typed: '',
    expect: refused(1, 'not_accepted', true),
  },
  {
    name: 'only spaces',
    terminal: 'present',
    typed: '   ',
    expect: refused(1, 'not_accepted', true),
  },
  {
    name: 'only tabs and spaces',
    terminal: 'present',
    typed: ' \t \t',
    expect: refused(1, 'not_accepted', true),
  },
  {
    name: 'the end of input',
    terminal: 'present',
    typed: null,
    expect: refused(1, 'not_accepted', true),
  },
];

/** Every string value of a parsed output line. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(strings);
  return [];
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * The image of a surface at a commit, as `docs/design/gate.md` defines it: the SHA-256 of the
 * canonical JSON text of `[path, mode, object]` of every non-folder entry a baseline prefix covers,
 * sorted by path in UTF-16 code units.
 */
function imageAt(repository: string, commit: string, baselines: readonly string[]): string {
  const entries = git(repository, ['ls-tree', '-r', '--full-tree', commit])
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [meta, path] = line.split('\t') as [string, string];
      const [mode, , object] = meta.split(' ') as [string, string, string];
      return [path, mode, object] as const;
    })
    .filter(([path]) => baselines.some((prefix) => path.startsWith(prefix)))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256(JSON.stringify(entries));
}

test('temrax gate accept follows the note', async (t) => {
  const gw = await gateWorld(t);
  const headTree = git(gw.bare, ['rev-parse', `${gw.head}^{tree}`]);
  const image = imageAt(gw.bare, gw.head, ['baselines/ui/']);
  let clock = Date.UTC(2026, 11, 8, 9, 0, 0);

  for (const entry of CASES)
    await t.test(entry.name, async () => {
      clock += 60_000;
      const now = new Date(clock);
      const shown: string[] = [];
      const asked: string[] = [];
      const terminal: Terminal = {
        show: (text) => void shown.push(text),
        ask: async (question) => {
          asked.push(question);
          return entry.typed ?? null;
        },
      };
      const host: Host =
        entry.terminal === 'absent'
          ? { ...gw.host, now: () => now }
          : {
              ...gw.host,
              terminal: () => (entry.terminal === 'present' ? terminal : null),
              now: () => now,
            };
      const surfaces = (entry.surfaces ?? ['screens']).flatMap((id) => ['--surface', id]);
      const argv = gw.acceptArgs([...surfaces, ...(entry.extra ?? [])]);
      if (entry.missingContract === true) {
        const at = argv.indexOf('--contract');
        argv[at + 1] = join(gw.world.root, 'no-such-contract-head.json');
      }
      const before = gw.tip(ACCEPTANCES);
      const linesBefore = gw.world.lines.length;
      const exit = await gw.run(argv, host);
      const after = gw.tip(ACCEPTANCES);
      const lines = gw.world.lines.slice(linesBefore);
      assert.ok(lines.length > 0, 'the command writes its output line');
      const last = JSON.parse(lines.at(-1)!) as unknown;
      const values = strings(last);

      const wanted = entry.expect;
      const found: string[] = [];
      if (exit !== wanted.exit) found.push(`exit ${exit}, expected ${wanted.exit}`);
      if (wanted.code !== null && !values.includes(wanted.code))
        found.push(`no code ${wanted.code} in the output line`);
      if (!wanted.asks && asked.length > 0) found.push('the question was asked');
      if (wanted.asks && asked.length !== 1) found.push(`asked ${asked.length} times, not once`);
      if (wanted.record === 'none' && after !== before) found.push('an acceptance was written');
      if (wanted.record === 'written' && after === before) found.push('no acceptance was written');
      assert.deepEqual(found, []);

      // "The typed text appears in the output only once it was accepted."
      const typedNow = asked.length > 0 ? entry.typed : undefined;
      if (after === before && typeof typedNow === 'string' && typedNow.trim() !== '')
        for (const line of lines)
          assert.ok(!line.includes(typedNow.trim()), 'the unaccepted typed text appears');

      // 3. What the terminal shows before the question: repository, pull request, head, its tree,
      //    the contract's package and digest, each named surface with its mode and image.
      if (asked.length > 0) {
        const text = [...shown, ...asked].join('\n');
        for (const part of [NAME, String(PULL), gw.head, headTree, 'demo', gw.contract])
          assert.ok(text.includes(part), `the terminal shows ${part}`);
        for (const part of ['screens', 'owner', image])
          assert.ok(text.includes(part), `the terminal shows the surface's ${part}`);
      }

      if (after === before) return;
      // 5. The written record: the typed account, provenance `interactive-text-rule`, the host
      //    clock's time, the head, its tree and the image; the output names its digest.
      assert.ok(after !== null);
      const paths = (
        before === null
          ? git(gw.bare, ['ls-tree', '-r', '--name-only', after])
          : git(gw.bare, ['diff-tree', '-r', '--no-commit-id', '--name-only', before, after])
      )
        .split('\n')
        .filter(Boolean);
      assert.equal(paths.length, 1, 'one record is added');
      const text = git(gw.bare, ['show', `${after}:${paths[0]}`]);
      const record = parseGovernanceRecord(text, 'acceptance');
      const typed = entry.typed ?? '';
      assert.equal(record.approver.account, typed.trim(), 'the typed account without white space');
      assert.equal(record.approver.account.toLowerCase(), APPROVER.toLowerCase());
      assert.equal(record.repository, NAME);
      assert.equal(record.accepted.head, gw.head);
      assert.equal(record.accepted.tree, headTree);
      assert.deepEqual(record.accepted.surfaces, [{ id: 'screens', image }]);
      assert.equal(record.contract, gw.contract);
      assert.equal(record.provenance, 'interactive-text-rule');
      assert.equal(Date.parse(record.acceptedAt), now.getTime(), 'the host clock is the time');
      const digest = governanceRecordDigest(record);
      for (const part of [digest, gw.head, headTree, image])
        assert.ok(values.includes(part), `the output line names ${part}`);
    });
});
