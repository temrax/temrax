// Project files in a folder of a client (`.Codex/hooks.json`). `.agents/x` is in
// work-route-project-files-agents.test.ts; instruction files at the root are in
// work-route-instruction-files*.test.ts.
import test, { after, describe } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { projectFileBlocks } from './support/work-project-file.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

describe('Project file changes during a work command', () => {
  test(
    'project file blocks staging and the next login: .Codex/hooks.json',
    compiledToyOptions(),
    projectFileBlocks('.Codex/hooks.json'),
  );
});
