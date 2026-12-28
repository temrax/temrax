// The delivery controller on the command line. It decides, records and simulates; nothing here can
// submit, publish or merge (docs/delivery/controller.md).
//
//   node scripts/delivery-controller/main.ts replay [--json]
//   node scripts/delivery-controller/main.ts handoff --state <dir> --file <handoff.json>
//   node scripts/delivery-controller/main.ts status --state <dir>
//   node scripts/delivery-controller/main.ts watch-once --state <dir> --repository <owner/name>
//   node scripts/delivery-controller/main.ts reconcile --state <dir> --target <id:ref> --by <name>
//                                                     --note <text>
//   node scripts/delivery-controller/main.ts authorise --state <dir> --target <id:ref>
//                                                      --session <id> --role <role> --by <name>
//   node scripts/delivery-controller/main.ts revoke --state <dir> --target <id:ref> --session <id>
//                                                   --by <name>
//   node scripts/delivery-controller/main.ts command|what-if --state <dir> --file <command.json>
//
// Exit codes: 0 done; 1 a replayed scenario missed its expectation; 2 refused.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { HookBlocked } from '../../.githooks/lib/process.ts';
import { commandEvent, dueEnds, endDueCommands, giveCommand, readCommand } from './commands.ts';
import { describe, observe } from './controller.ts';
import { ghReader, observeGitHub, readTarget, type Reader } from './github.ts';
import { handOver, readHandoff } from './handoff.ts';
import {
  clearLeftLock,
  fileStorage,
  JOURNAL_FILE,
  openJournal,
  readLines,
  targetFolder,
  withWriterLock,
  type Journal,
} from './journal.ts';
import { ControllerRefusal, targetKey, type EventBody, type Target } from './model.ts';
import { NIGHT } from './night.ts';
import { decide, reduce } from './policy.ts';
import { SCENARIOS } from './scenarios.ts';
import type { State } from './state.ts';
import { describeSteering } from './steering.ts';

const REPOSITORY = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/;
const NOTHING_SUBMITTED = 'simulation: nothing was submitted';

type Say = (line: string) => void;

/** The options of a command: each one is required, and any other one is refused. */
function optionsOf<Name extends string>(
  args: readonly string[],
  names: readonly Name[],
): Record<Name, string> {
  const options = Object.fromEntries(names.map((name) => [name, { type: 'string' as const }]));
  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({ args: [...args], options, strict: true, allowPositionals: false }));
  } catch {
    throw new ControllerRefusal('option_unknown', `the options are: --${names.join(', --')}`);
  }
  const absent = names.find((name) => !values[name]);
  if (absent) throw new ControllerRefusal('option_missing', `--${absent} is required`);
  return values as Record<Name, string>;
}

/** The state folder outlives every checkout and must never be committed, so it lies in none. */
function stateFolder(given: string): string {
  let existing = resolve(given);
  while (!existsSync(existing)) existing = dirname(existing);
  for (let folder = realpathSync(existing); ; folder = dirname(folder)) {
    if (existsSync(join(folder, '.git')))
      throw new ControllerRefusal('state_in_checkout', 'the state folder lies in a Git checkout');
    if (folder === dirname(folder)) return resolve(given);
  }
}

function withJournal<T>(state: string, target: Target, say: Say, act: (journal: Journal) => T): T {
  const folder = targetFolder(state, target);
  return withWriterLock(folder, () => {
    const journal = openJournal(fileStorage(folder));
    if (journal.cutOff) say(`cut off a torn last line of ${journal.cutOff} bytes`);
    return act(journal);
  });
}

function replay(args: readonly string[], say: Say): number {
  if (args.length > 1 || (args[0] ?? '--json') !== '--json')
    throw new ControllerRefusal('option_unknown', 'the only option is --json');
  const results = [...SCENARIOS, ...NIGHT].map(({ name, title, run, expected }) => {
    const { decisions, effects } = run();
    const met = JSON.stringify({ decisions, effects }) === JSON.stringify(expected);
    return { name, title, decisions, effects, expected, met };
  });
  const missed = results.filter(({ met }) => !met).length;
  if (args.length) say(JSON.stringify(results, null, 2));
  else {
    for (const { name, title, decisions, effects, expected, met } of results) {
      say(`${met ? 'met   ' : 'MISSED'} ${name}: ${title}`);
      for (const line of effects) say(`         effect    ${line}`);
      for (const line of decisions) say(`         decision  ${line}`);
      if (!met) say(`         expected  ${JSON.stringify(expected)}`);
    }
    say(`${results.length - missed} of ${results.length} expectations met; ${NOTHING_SUBMITTED}`);
  }
  return missed ? 1 : 0;
}

function handoff(args: readonly string[], say: Say): number {
  const { state, file } = optionsOf(args, ['state', 'file']);
  const folder = stateFolder(state);
  const received = readHandoff(readFileSync(resolve(file), 'utf8'));
  say(withJournal(folder, received.target, say, (journal) => handOver(journal, received)));
  return 0;
}

/** Reads without a lock and changes nothing, so it also works beside a running writer. */
function storedState(file: string, now: string): State {
  const state = reduce(readLines(readFileSync(file, 'utf8')).events);
  // A command that is over must not show as running only because nobody has written since.
  return reduce(dueEnds({ state }, now), state);
}

function status(args: readonly string[], say: Say, now: string): number {
  const root = stateFolder(optionsOf(args, ['state']).state);
  const journals = (existsSync(root) ? readdirSync(root).sort() : [])
    .map((name) => join(root, name, JOURNAL_FILE))
    .filter((file) => existsSync(file));
  if (!journals.length) say('nothing was handed over');
  for (const file of journals) {
    const state = storedState(file, now);
    for (const target of state.targets)
      for (const line of [`target ${targetKey(target.target)}`, ...describeSteering(target)])
        say(line);
    for (const decision of decide(state)) say(`  ${describe(decision)}`);
  }
  return 0;
}

function watchOnce(
  args: readonly string[],
  say: Say,
  now: string,
  readerOf: (name: string) => Reader,
): number {
  const { state, repository } = optionsOf(args, ['state', 'repository']);
  if (!REPOSITORY.test(repository))
    throw new ControllerRefusal('repository_invalid', 'the repository is owner/name');
  const folder = stateFolder(state);
  const reader = readerOf(repository);
  const target = readTarget(reader);
  const decisions = withJournal(folder, target, say, (journal) =>
    observe(
      journal,
      () => observeGitHub(reader, target, journal.state.targets[0], `read-${journal.length + 1}`),
      now,
    ),
  );
  say(`target ${targetKey(target)}; ${NOTHING_SUBMITTED}`);
  for (const decision of decisions) say(`  ${describe(decision)}`);
  return 0;
}

/** The folder of a target that has a journal; a mistyped target must not start one. */
function knownFolder(state: string, target: Target): string {
  const folder = targetFolder(state, target);
  if (existsSync(folder)) return folder;
  throw new ControllerRefusal('target_unknown', 'nothing was ever stored for this target');
}

/** Records what a person says by name about a target. */
function recordWord(
  where: Record<'state' | 'target', string>,
  say: Say,
  now: string,
  word: EventBody,
) {
  const [repositoryId = '', ref = ''] = where.target.split(/:(.*)/su);
  const target = { repositoryId: Number(repositoryId), ref };
  const state = stateFolder(where.state);
  const folder = knownFolder(state, target);
  if (word.type === 'reconciled') clearLeftLock(folder);
  withJournal(state, target, say, (journal) => {
    endDueCommands(journal, now);
    const sequence = journal.record({ ...word, id: `event-${journal.length + 1}`, target });
    say(sequence === null ? 'nothing changed' : `${word.type} as line ${sequence}`);
  });
  return 0;
}

/** A person has looked at a stopped target or a lock left behind. */
function reconcile(args: readonly string[], say: Say, now: string): number {
  const { by, note, ...where } = optionsOf(args, ['state', 'target', 'by', 'note']);
  return recordWord(where, say, now, { type: 'reconciled', by, note });
}

function authorise(args: readonly string[], say: Say, now: string): number {
  const { state, target, ...who } = optionsOf(args, ['state', 'target', 'session', 'role', 'by']);
  return recordWord({ state, target }, say, now, { type: 'session_authorised', ...who });
}

function revoke(args: readonly string[], say: Say, now: string): number {
  const { state, target, ...who } = optionsOf(args, ['state', 'target', 'session', 'by']);
  return recordWord({ state, target }, say, now, { type: 'session_revoked', ...who });
}

function commandForm(args: readonly string[]) {
  const options = optionsOf(args, ['state', 'file']);
  const asked = readCommand(readFileSync(resolve(options.file), 'utf8'));
  const state = stateFolder(options.state);
  return { asked, state, file: join(knownFolder(state, asked.target), JOURNAL_FILE) };
}

function command(args: readonly string[], say: Say, now: string): number {
  const { asked, state } = commandForm(args);
  const give = (journal: Journal) => giveCommand(journal, asked, now);
  const { refused, revision } = withJournal(state, asked.target, say, give);
  const answer = refused ? `refused (${refused})` : 'accepted';
  say(`command ${asked.id} ${answer}, revision ${revision}`);
  return refused ? 2 : 0;
}

/** What a command would change. Reads without a lock and stores nothing. */
function whatIf(args: readonly string[], say: Say, now: string): number {
  const { asked, file } = commandForm(args);
  const before = storedState(file, now);
  // The same question under an ID of its own, so that a stored command can be asked about again.
  const after = reduce([{ ...commandEvent(asked, now), id: 'what-if' }], before);
  const refused = after.targets[0]!.steering.judged.at(-1)!.refused;
  const answer = refused ? `refused (${refused})` : 'accepted';
  say(`command ${asked.id} would be ${answer}; nothing was stored`);
  const [present, then] = [before, after].map((state) => decide(state).map(describe));
  if (JSON.stringify(present) === JSON.stringify(then)) say('no decision would change');
  else {
    for (const line of present!) say(`  now   ${line}`);
    for (const line of then!) say(`  then  ${line}`);
  }
  return refused ? 2 : 0;
}

const COMMANDS = { handoff, status, reconcile, authorise, revoke, command, 'what-if': whatIf };

export function run(
  [name = '', ...args]: readonly string[],
  say: Say,
  readerOf: (repository: string) => Reader = ghReader,
  now = new Date().toISOString(),
): number {
  try {
    if (name === 'replay') return replay(args, say);
    if (name === 'watch-once') return watchOnce(args, say, now, readerOf);
    if (Object.hasOwn(COMMANDS, name))
      return COMMANDS[name as keyof typeof COMMANDS](args, say, now);
    throw new ControllerRefusal(
      'command_unknown',
      `the commands are replay, watch-once, ${Object.keys(COMMANDS).join(', ')}`,
    );
  } catch (error) {
    if (error instanceof ControllerRefusal) say(`refused (${error.code}): ${error.message}`);
    else if (error instanceof HookBlocked) say(`refused (read_failed): ${error.message}`);
    else throw error;
    return 2;
  }
}

if (import.meta.main)
  process.exitCode = run(process.argv.slice(2), (line) => process.stdout.write(`${line}\n`));
