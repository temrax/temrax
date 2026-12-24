// What Git answered for each squash that a collection had it work out. The answer follows from the two
// commits alone, so nobody has to ask for it again. The file stands beside the journal and is no record:
// without it the next collection asks once more.
import { fullId } from './local-git.ts';
import { memoryFile } from './memory-file.ts';

const FILE = 'squashes.json';

/** The tree that a squash of `head` onto a commit gives. `null`: the two do not fit together. */
export type SquashTrees = ReadonlyMap<string, string | null>;

export const squashOf = (onto: string, head: string) => `${onto} ${head}`;

export interface SquashMemory {
  read(): SquashTrees;
  /** Replaces what is remembered. */
  keep(trees: SquashTrees): void;
}

const isAnswer = ([name, tree]: [string, unknown]): boolean =>
  name.split(' ').length === 2 &&
  name.split(' ').every((id) => fullId.test(id)) &&
  (tree === null || (typeof tree === 'string' && fullId.test(tree)));

export function squashMemory(folder: string): SquashMemory {
  const file = memoryFile(folder, FILE);
  return {
    read() {
      const kept = file.read() as { schemaVersion?: unknown; trees?: object } | undefined;
      const answers = Object.entries(kept?.trees ?? {});
      return kept?.schemaVersion === 1 && answers.every(isAnswer) ? new Map(answers) : new Map();
    },
    keep: (trees) => file.keep({ schemaVersion: 1, trees: Object.fromEntries(trees) }),
  };
}
