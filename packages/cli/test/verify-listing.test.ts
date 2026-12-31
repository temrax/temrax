import test from 'node:test';
import { HIDING, write, helper, own, listing } from './support/verify-listing.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

for (const [what, when, code, before, expected] of [
  ['writes it again as it was', 'list', write('src/.gitignore', own), own, null],
  [
    'writes one where the commit ignores the folder',
    'list',
    write('out/.gitignore', '*\n'),
    null,
    null,
  ],
  ['writes nothing', 'never', '', own, null],
  ['leaves the link and adds a file', 'list', helper, 'link', 'dirty_tree'],
  ['adds a file alone', 'list', helper, null, 'dirty_tree'],
  ['adds one that everybody sees', 'list', write('src/.gitignore', 'x\n'), null, 'dirty_tree'],
  ['writes the one of the root as it was', 'list', write('.gitignore', own), own, null],
  ['leaves the one of the root', 'never', '', own, null],
] as const)
  test(
    `listing and ignore files: a test file ${what}`,
    listing(what, when, code, before, expected),
  );
