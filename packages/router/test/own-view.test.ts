// Temrax reviews itself through this router. A file of this repository that a fixed secret
// recognizer matches is withheld whole from every review view, so its reviewer could not read it;
// test fixtures build secret-shaped values at run time instead. Git lists the tracked files.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { blobText, releaseRules } from '../src/view/release-rules.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('no tracked file of this repository is withheld by the fixed secret recognizers', (t) => {
  const listed = spawnSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' });
  if (listed.status !== 0) {
    t.skip('not a Git checkout');
    return;
  }
  const files = listed.stdout.split('\0').filter(Boolean);
  assert.ok(files.length > 100);
  const rules = releaseRules({ exclude: [], secretPatterns: [] });
  const withheld = files.filter((file) => {
    const text = blobText(readFileSync(join(root, file)));
    return text !== null && rules.secret(text);
  });
  assert.deepEqual(withheld, []);
});
