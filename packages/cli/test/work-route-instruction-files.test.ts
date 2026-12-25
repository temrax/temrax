// Instruction files at the root (`AGENTS.override.md`). Lower-case `agents.override.md` is in
// work-route-instruction-files-lower.test.ts.
import test, { after, describe } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { projectFileBlocks } from './support/work-project-file.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

describe('Project file changes during a work command', () => {
  test(
    'project file blocks staging and the next login: AGENTS.override.md',
    compiledToyOptions(),
    projectFileBlocks('AGENTS.override.md'),
  );
});
