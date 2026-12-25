// Project files in a folder of a client (`.agents/x`). `.Codex/hooks.json` is in
// work-route-project-files.test.ts.
import test, { after, describe } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { projectFileBlocks } from './support/work-project-file.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

describe('Project file changes during a work command', () => {
  test(
    'project file blocks staging and the next login: .agents/x',
    compiledToyOptions(),
    projectFileBlocks('.agents/x'),
  );
});
