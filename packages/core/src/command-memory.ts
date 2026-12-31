// What one run of a command has found out, so that it asks the same question only once. Nothing
// leaves the run: every command opens its own memory, and outside of one every question is asked.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

/**
 * `lasting` answers cannot change, like the content behind a full object ID. `live` answers, like
 * refs and settings, hold until the command or the project changes something.
 */
export type AnswerKind = 'lasting' | 'live';

interface Memory {
  readonly lasting: Map<string, unknown>;
  live: Map<string, unknown>;
  closed: boolean;
}

const commands = new AsyncLocalStorage<Memory>();

function openMemory(): Memory | undefined {
  const memory = commands.getStore();
  return memory?.closed ? undefined : memory;
}

/** Runs one command with a memory of its own, also beside or inside another command. */
export async function inCommand<T>(run: () => Promise<T>): Promise<T> {
  const memory: Memory = { lasting: new Map(), live: new Map(), closed: false };
  try {
    return await commands.run(memory, run);
  } finally {
    // Work that the command left behind asks anew.
    memory.closed = true;
    memory.lasting.clear();
    memory.live.clear();
  }
}

/**
 * The answer to the question that `key` names in full, read once in a command. Only an answer that
 * `isFound` accepts is kept: a failure or a missing object is asked about again.
 */
export function once<T>(
  kind: AnswerKind,
  key: readonly unknown[],
  read: () => T,
  isFound: (answer: Awaited<T>) => boolean,
): T {
  const memory = openMemory();
  if (!memory) return read();
  // An answer on its way stays with the map it was asked for, which `dropLive` replaces.
  const answers = memory[kind];
  // Environments can hold secrets, so the key keeps only a digest.
  const question = createHash('sha256').update(JSON.stringify(key)).digest('hex');
  if (answers.has(question)) return answers.get(question) as T;
  const answer = read();
  if (answer instanceof Promise) {
    const forget = () => answers.delete(question);
    answers.set(question, answer);
    answer.then((found) => isFound(found) || forget(), forget);
  } else if (isFound(answer as Awaited<T>)) answers.set(question, answer);
  return answer;
}

/** Ends every live answer: call it right before a decision that must not rest on an earlier one. */
export function dropLive(): void {
  const memory = openMemory();
  if (memory) memory.live = new Map();
}

/** Runs work that can change refs, settings or the checkout. No live answer outlasts either side. */
export async function whileChanging<T>(work: () => Promise<T>): Promise<T> {
  dropLive();
  try {
    return await work();
  } finally {
    dropLive();
  }
}
