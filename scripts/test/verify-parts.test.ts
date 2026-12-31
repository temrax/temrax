// Keep the installed Linux planner and suite tool policy in step with CI.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { nodeTestParts } from '../../packages/runner-node/src/index.ts';
import { partRules } from '../../packages/cli/src/queue-parts.ts';
import { GITLEAKS_TESTS, needsGitleaks } from '../ci/gate.ts';
import { testParts, UNKNOWN_MS } from '../ci/test-parts.ts';

test('the installed runner follows the Linux balance, including unmeasured files', () => {
  const files = Array.from({ length: 48 }, (_, i) => 'test/' + i + '.test.mjs');
  const times = Object.fromEntries(files.slice(0, 40).map((file, i) => [file, 1400 * i]));
  const measured = nodeTestParts(files, JSON.stringify(times));
  // The installed runner stays at eight parts, CI may use more.
  const most = 8;
  assert.deepEqual(measured.lists, testParts('linux', files, times, undefined, undefined, most));
  assert.ok(testParts('linux', files, times).length > most);
  assert.equal(nodeTestParts(['new'], JSON.stringify(times)).slowestMs, UNKNOWN_MS);
  for (const text of [undefined, '{', '{}'])
    assert.deepEqual(nodeTestParts(files, text).lists, [files]);
});

test('the suite and the Docker evidence test pin the same postgres image', () => {
  const file = 'packages/bench/test/resources-docker.test.ts';
  const source = readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
  const image = /process\.env\.TEMRAX_EVIDENCE_IMAGE\s*\?\?\s*'([^']+)'/u.exec(source)?.[1];
  const { tools } = partRules.tools([file]);
  assert.equal(tools.length, 1);
  const [tool] = tools;
  assert.ok(tool);
  assert.equal(tool.name + ':' + tool.version + '@sha256:' + tool.digest, image);
});

test('suite tool identities match the trusted workflow and the locked wheels', () => {
  const files = [
    ...GITLEAKS_TESTS,
    'scripts/test/pinned-review.test.ts',
    'packages/cli/test/stack-adapter.test.ts',
  ];
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  for (const file of files)
    assert.equal(
      partRules
        .tools([file])
        .tools.some((tool) =>
          workflow.includes(tool.name.toUpperCase() + '_VERSION: ' + tool.version),
        ),
      needsGitleaks(file),
    );
  const wheels = readFileSync(
    new URL('../../.github/python/requirements.txt', import.meta.url),
    'utf8',
  ).replaceAll('\r\n', '\n');
  const { tools } = partRules.tools(files);
  for (const tool of tools) {
    if (tool.name === 'pytest') {
      assert.equal(tool.digest, createHash('sha256').update(wheels).digest('hex'));
      assert.ok(wheels.includes('pytest==' + tool.version + ' '));
    } else {
      assert.ok(workflow.includes(tool.digest));
      assert.ok(workflow.includes(tool.version));
    }
  }
});
