// A pull request installs pytest in the part that holds a test which needs it. The merge queue
// decides which tests those are; this keeps the two lists equal.
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { partRules } from '../../packages/cli/src/queue-parts.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

test('ci.yml gives pytest on a pull request to exactly the files the queue gives it to', () => {
  const ci = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  const found = /grep -qxE '([^']+)' <<< "\$files"/.exec(ci)?.[1];
  assert.ok(found, 'the step that looks for tests that need pytest');
  const inCi = new RegExp(`^(?:${found})$`);
  const files = globSync(['packages/*/test/**/*.test.ts', 'scripts/test/**/*.test.ts'], {
    cwd: ROOT,
  }).map((file) => file.replaceAll('\\', '/'));
  const inQueue = files.filter((file) =>
    partRules.tools([file]).tools.some((tool) => tool.name === 'pytest'),
  );
  assert.ok(inQueue.length > 0);
  assert.deepEqual(files.filter((file) => inCi.test(file)).sort(), inQueue.sort());
});
