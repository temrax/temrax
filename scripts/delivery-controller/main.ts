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
//   node scripts/delivery-controller/main.ts throughput --file <timeline.json>
//
// Exit codes: 0 done; 1 a replayed scenario missed its expectation; 2 refused.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { HookBlocked } from '../../.githooks/lib/process.ts';
import { endDueCommands, giveCommand, readCommand } from './commands.ts';
import { describe, observe } from './controller.ts';
import { ghReader, observeGitHub, readTarget, type Reader } from './github.ts';
import { handOver, readHandoff } from './handoff.ts';
import {
  fileStorage,
  JOURNAL_FILE,
  openJournal,
  recordNext,
  targetFolder,
  withWriterLock,
  type Journal,
} from './journal.ts';
import { ControllerRefusal, targetKey, type OwnBody, type Target } from './model.ts';
import { NIGHT } from './night.ts';
import { decide } from './policy.ts';
import { SCENARIOS } from './scenarios.ts';
import { memoryStorage } from './simulated.ts';
import { describeSteering } from './steering.ts';
import { describeThroughput, readTimeline } from './throughput.ts';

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
  const state = resolve(given);
  if (!existsSync(state))
    throw new ControllerRefusal('state_missing', 'make the state folder first; it is not there');
  for (let folder = realpathSync(state); ; folder = dirname(folder)) {
    if (existsSync(join(folder, '.git')))
      throw new ControllerRefusal('state_in_checkout', 'the state folder lies in a Git checkout');
    if (folder === dirname(folder)) return state;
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

function handoff(args: readonly string[], say: Say, now: string): number {
  const { state, file } = optionsOf(args, ['state', 'file']);
  const folder = stateFolder(state);
  const received = readHandoff(readFileSync(resolve(file), 'utf8'));
  const store = (journal: Journal) => {
    // A reassignment that is over must not refuse anybody only because nobody has written since.
    endDueCommands(journal, now);
    return handOver(journal, received);
  };
  say(withJournal(folder, received.target, say, store));
  return 0;
}

/** The journal on a copy in memory: takes no lock, so it also works beside a running writer. */
function copyOf(file: string, now: string): Journal {
  const storage = memoryStorage();
  storage.append(readFileSync(file, 'utf8'));
  const journal = openJournal(storage);
  // A command that is over must not show as running only because nobody has written since.
  endDueCommands(journal, now);
  return journal;
}

function status(args: readonly string[], say: Say, now: string): number {
  const root = stateFolder(optionsOf(args, ['state']).state);
  const journals = readdirSync(root)
    .sort()
    .map((name) => join(root, name, JOURNAL_FILE))
    .filter((file) => existsSync(file));
  if (!journals.length) say('nothing was handed over');
  for (const file of journals) {
    const { state } = copyOf(file, now);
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
      (_, basedOn) => observeGitHub(reader, target, journal.state.targets[0], basedOn),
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
  word: OwnBody,
) {
  const [repositoryId = '', ref = ''] = where.target.split(/:(.*)/su);
  const target = { repositoryId: Number(repositoryId), ref };
  const state = stateFolder(where.state);
  knownFolder(state, target);
  withJournal(state, target, say, (journal) => {
    endDueCommands(journal, now);
    const sequence = recordNext(journal, target, word);
    say(sequence === null ? 'nothing changed' : `${word.type} as line ${sequence}`);
  });
  return 0;
}

/** A person has looked at a stopped target. */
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

/** What a command would change once the world is read again. Gives it to a copy, stores nothing. */
function whatIf(args: readonly string[], say: Say, now: string): number {
  const { asked, file } = commandForm(args);
  const journal = copyOf(file, now);
  const before = journal.state;
  const { refused } = giveCommand(journal, asked, now);
  const after = structuredClone(journal.state);
  after.targets[0]!.fresh = before.targets[0]!.fresh;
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

function throughput(args: readonly string[], say: Say): number {
  const { file } = optionsOf(args, ['file']);
  for (const line of describeThroughput(readTimeline(readFileSync(resolve(file), 'utf8'))))
    say(line);
  say(NOTHING_SUBMITTED);
  return 0;
}

const COMMANDS = {
  handoff,
  status,
  reconcile,
  authorise,
  revoke,
  command,
  'what-if': whatIf,
  throughput,
};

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
