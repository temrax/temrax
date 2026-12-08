// `temrax gate accept` (REQ-GATE-004, -005): the only way an acceptance is made. It runs only at a
// terminal, takes no option that answers for the approver, shows what is accepted, and writes the
// record only for the account typed there when the base lists it as an approver; the gate then
// counts it for the accepted head. The terminal is a stub that records what it was shown and asked.
// Accounts, repositories and records are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { surfaceImages } from '@temrax/gate';
import { parseGovernanceRecord } from '@temrax/schema/governance';
import { ACCEPT_QUESTION } from '../src/gate.ts';
import { processHost } from '../src/host.ts';
import type { Host, Terminal } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { APPROVER, gateWorld, git } from './support/gate-world.ts';
import type { GateWorld } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

const ACCEPTANCES = 'refs/temrax/acceptances';
const ACCEPTED_AT = new Date('2030-01-02T03:04:05.000Z');

interface Desk {
  readonly host: Host;
  readonly shown: string[];
  readonly asked: string[];
}

/** A host whose terminal answers `answer` to the question; `null` is the end of input. */
function desk(world: GateWorld, answer: string | null): Desk {
  const shown: string[] = [];
  const asked: string[] = [];
  const terminal: Terminal = {
    show: (text) => void shown.push(text),
    ask: async (question) => {
      asked.push(question);
      return answer;
    },
  };
  return {
    host: { ...world.host, terminal: () => terminal, now: () => ACCEPTED_AT },
    shown,
    asked,
  };
}

const surfaceArgs = ['--surface', 'screens'];

test('without a terminal the command is refused before anything is read', async (t) => {
  const world = await gateWorld(t);
  for (const host of [world.host, { ...world.host, terminal: () => null }]) {
    assert.equal(await world.run(world.acceptArgs(surfaceArgs), host), EXIT.refused);
    assert.equal(world.last().refusal, 'terminal_required');
  }
  assert.equal(world.tip(ACCEPTANCES), null);
});

test('no option answers for the approver: account, yes and batch options are refused', async (t) => {
  const world = await gateWorld(t);
  const terminal = desk(world, APPROVER);
  for (const extra of [
    ['--account', APPROVER],
    ['--yes'],
    ['--approve'],
    ['--non-interactive'],
    ['--answer', APPROVER],
    ['--batch'],
  ]) {
    assert.equal(
      await world.run(world.acceptArgs([...surfaceArgs, ...extra]), terminal.host),
      EXIT.refused,
    );
    assert.equal(world.last().refusal, 'invalid_option');
  }
  assert.deepEqual(terminal.asked, []);
  assert.equal(world.tip(ACCEPTANCES), null);
});

test('a listed approver typing the account accepts exactly the shown surfaces at the head', async (t) => {
  const world = await gateWorld(t);
  const terminal = desk(world, ` ${APPROVER.toLowerCase()} `);
  assert.equal(await world.run(world.acceptArgs(surfaceArgs), terminal.host), EXIT.passed);
  const line = world.last();
  const repository = { repository: world.bare, git: gitPath() };
  const tree = git(world.bare, ['rev-parse', `${world.head}^{tree}`]);
  const [image] = await surfaceImages(repository, world.head, [
    { id: 'screens', baseline: ['baselines/ui/'] },
  ]);
  assert.equal(line.outcome, 'accepted');
  assert.equal(line.head, world.head);
  assert.equal(line.tree, tree);
  assert.equal(line.contract, world.contract);
  assert.deepEqual(line.surfaces, [image]);
  assert.equal(line.provenance, 'interactive-text-rule');
  // The terminal showed what is accepted before it asked.
  assert.deepEqual(terminal.asked, [ACCEPT_QUESTION]);
  const [text] = terminal.shown;
  for (const part of [world.head, tree, world.contract, 'screens (owner)', image!.image])
    assert.ok(text!.includes(part), part);
  // The record in the store is the one the line names.
  const stored = git(world.bare, ['cat-file', 'blob', `${ACCEPTANCES}:${line.digest}`]);
  const record = parseGovernanceRecord(stored, 'acceptance');
  assert.equal(record.approver.account, APPROVER.toLowerCase());
  assert.equal(record.acceptedAt, ACCEPTED_AT.toISOString());
  assert.equal(record.accepted.head, world.head);
});

test('an unlisted account is refused, writes nothing and is never repeated', async (t) => {
  const world = await gateWorld(t);
  const typed = 'Someone-Else';
  const terminal = desk(world, typed);
  assert.equal(await world.run(world.acceptArgs(surfaceArgs), terminal.host), EXIT.domainBlocked);
  const line = world.last();
  assert.equal(line.outcome, 'refused');
  assert.equal(line.reason.code, 'approver_unlisted');
  assert.ok(!world.world.lines.join('\n').includes(typed));
  assert.equal(world.tip(ACCEPTANCES), null);
});

for (const answer of ['', '   ', null])
  test(`an answer of ${JSON.stringify(answer)} accepts nothing`, async (t) => {
    const world = await gateWorld(t);
    const terminal = desk(world, answer);
    assert.equal(await world.run(world.acceptArgs(surfaceArgs), terminal.host), EXIT.domainBlocked);
    assert.equal(world.last().outcome, 'not_accepted');
    assert.equal(world.tip(ACCEPTANCES), null);
  });

test('a surface the contract head does not declare is refused before the question', async (t) => {
  const world = await gateWorld(t);
  const terminal = desk(world, APPROVER);
  for (const surfaces of [['--surface', 'charts'], ['--surface', 'Not An Id'], []]) {
    assert.equal(await world.run(world.acceptArgs(surfaces), terminal.host), EXIT.refused);
    assert.ok(
      ['surface_unknown', 'invalid_option', 'missing_option'].includes(world.last().refusal),
    );
  }
  assert.deepEqual(terminal.asked, []);
  assert.equal(world.tip(ACCEPTANCES), null);
});

test('the gate counts the acceptance for its head and misses it once the head moves', async (t) => {
  const world = await gateWorld(t);
  const reasonsOf = async () => {
    await world.run(world.gateArgs());
    return world.last().decision.reasons as { code: string; surface: string | null }[];
  };
  const missing = (reasons: { code: string; surface: string | null }[]) =>
    reasons.some((reason) => reason.code === 'acceptance_missing' && reason.surface === 'screens');
  assert.ok(missing(await reasonsOf()));
  assert.equal(await world.run(world.acceptArgs(surfaceArgs), desk(world, APPROVER).host), 0);
  const accepted = await reasonsOf();
  assert.ok(!accepted.some((reason) => reason.surface === 'screens'));
  // Twin: a new head of the same delivery needs a fresh acceptance.
  const moved = world.commitOn(
    world.head,
    { 'ui/screen.ts': 'export const screen = 3;\n' },
    'More',
  );
  await world.vcs.openDraft({ id: 9, base: world.base, head: moved });
  await world.vcs.ready(9);
  git(world.checkout, ['checkout', '--quiet', '--detach', moved]);
  const args = world.gateArgs();
  args[args.indexOf('7')] = '9';
  await world.run(args);
  const reasons = world.last().decision.reasons as { code: string; surface: string | null }[];
  assert.ok(
    reasons.some((reason) => reason.code === 'acceptance_stale' && reason.surface === 'screens'),
  );
});

test('the process host offers a terminal only when standard input and standard error are terminals', () => {
  const host = processHost();
  const interactive = process.stdin.isTTY === true && process.stderr.isTTY === true;
  // Under the test runner standard input is a pipe: no terminal, so nothing can answer.
  assert.equal(host.terminal?.() === null, !interactive);
});
