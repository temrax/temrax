// Instruction files at the root. Project files in a folder of a client are in
// work-route-project-files.test.ts.
import test, { after, describe } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { projectFileBlocks } from './support/work-project-file.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

describe('Project file changes during a work command', { concurrency: 2 }, () => {
  for (const path of ['AGENTS.override.md', 'agents.override.md']) {
    test(
      'project file blocks staging and the next login: ' + path,
      compiledToyOptions(),
      projectFileBlocks(path),
    );
  }
});
