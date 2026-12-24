// What Git answered for each squash that a collection had it work out. The answer follows from the two
// commits alone, so nobody has to ask for it again. The file stands beside the journal and is no record:
// without it the next collection asks once more.
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fullId } from './local-git.ts';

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
  const file = join(folder, FILE);
  return {
    read() {
      try {
        const { schemaVersion, trees } = JSON.parse(readFileSync(file, 'utf8'));
        const answers = Object.entries(trees);
        return schemaVersion === 1 && answers.every(isAnswer)
          ? new Map(answers as [string, string | null][])
          : new Map();
      } catch {
        // Nothing is remembered yet, or not in this form.
        return new Map();
      }
    },
    keep(trees) {
      const draft = join(folder, `${FILE}.${randomUUID()}.tmp`);
      try {
        const text = JSON.stringify({ schemaVersion: 1, trees: Object.fromEntries(trees) });
        writeFileSync(draft, text + '\n', { flag: 'wx', mode: 0o600 });
        renameSync(draft, file);
      } catch {
        // A folder that cannot be written costs the next collection a question, and nothing else.
        rmSync(draft, { force: true });
      }
    },
  };
}
