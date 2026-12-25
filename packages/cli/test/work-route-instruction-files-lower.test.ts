// Instruction files at the root (`agents.override.md`). Upper-case `AGENTS.override.md` is in
// work-route-instruction-files.test.ts.
import test, { after, describe } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { projectFileBlocks } from './support/work-project-file.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

describe('Project file changes during a work command', () => {
  test(
    'project file blocks staging and the next login: agents.override.md',
    compiledToyOptions(),
    projectFileBlocks('agents.override.md'),
  );
});
