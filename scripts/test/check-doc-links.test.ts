import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { checkDocLinks, collectHeadings } from '../check-doc-links.ts';

function withTempDocs(files: Readonly<Record<string, string>>, run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'temrax-doc-links-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(root, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content, 'utf8');
    }
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('collectHeadings handles inline formatting, duplicate headings and ignores fenced code', () => {
  const markdown = [
    '# The `temrax` command',
    '```md',
    '# Ignored heading inside fence',
    '```',
    '## Setup',
    '## Setup',
    '## [Link heading](example.md) & details',
  ].join('\n');

  const headings = collectHeadings(markdown);
  assert.equal(headings.has('the-temrax-command'), true);
  assert.equal(headings.has('ignored-heading-inside-fence'), false);
  assert.equal(headings.has('setup'), true);
  assert.equal(headings.has('setup-1'), true);
  assert.equal(headings.has('link-heading--details'), true);
});

test('checkDocLinks passes valid inline and reference links and ignores code spans', () => {
  withTempDocs(
    {
      'README.md': [
        '# Home',
        'See [guide](docs/guide.md#usage), [ref][g] and `[fake](missing.md)`.',
        '```sh',
        'echo "[not-a-link](absent.md)"',
        '```',
        '[g]: docs/guide.md#usage-1',
      ].join('\n'),
      'docs/guide.md': '# Guide\n## Usage\n## Usage\n',
    },
    (root) => {
      const result = checkDocLinks(root, ['README.md', 'docs']);
      assert.deepEqual(result.failures, []);
      assert.equal(result.filesChecked, 2);
      assert.equal(result.linksChecked, 2);
    },
  );
});

test('checkDocLinks reports missing files, missing headings and unresolved references', () => {
  withTempDocs(
    {
      'README.md': [
        '# Home',
        '[missing file](nope.md)',
        '[missing heading](target.md#absent)',
        '[unresolved][missing-ref]',
      ].join('\n'),
      'target.md': '# Target\n## Present\n',
    },
    (root) => {
      const result = checkDocLinks(root, ['README.md', 'target.md']);
      assert.equal(result.failures.length, 3);
      assert.match(result.failures[0]!, /missing target "nope\.md"/);
      assert.match(result.failures[1]!, /missing heading "#absent"/);
      assert.match(result.failures[2]!, /unresolved reference link \[missing-ref\]/);
    },
  );
});
