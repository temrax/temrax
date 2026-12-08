// A private search list for tests of the submit that check the merging account's name: one
// invented word in the list form of the hooks. Writing it starts no hook and no scanner.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  PUBLIC_LIST_FOLDER,
  loadSearchList,
  type SearchList,
} from '../../../.githooks/lib/search-list.ts';

/** The invented word the list holds. */
export const LISTED_WORD = 'marrowlantern';

/** Writes the private list into `folder` and loads it with the public list of the hooks. */
export function testSearchList(folder: string): SearchList {
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'private.txt');
  writeFileSync(file, `# test private list\nZ3 i ${LISTED_WORD}\n`);
  return loadSearchList({ publicFolder: PUBLIC_LIST_FOLDER, privateFile: file });
}
