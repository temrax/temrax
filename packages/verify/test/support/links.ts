// Links to files in tests. Windows makes one only with a right of its own, which the runners of
// continuous integration have. So a test with such a link is skipped on a computer without the right
// and never on a runner.
import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { temporaryFolder } from './world.ts';

/** Whether this computer makes links to files. Where it does not, the test is marked as skipped. */
export function linksToFiles(t: TestContext): boolean {
  if (process.platform !== 'win32') return true;
  try {
    symlinkSync('nowhere', join(temporaryFolder(t, 'links'), 'link'), 'file');
    return true;
  } catch {
    assert.ok(!process.env.CI, 'the runner of CI can make links');
    t.skip('this computer makes no link to a file');
    return false;
  }
}
