import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { CLI_NAME } from '../src/main.ts';

const manifestUrl = new URL('../package.json', import.meta.url);

test('the package exposes exactly one command, named temrax', async () => {
  const manifest = JSON.parse(await readFile(manifestUrl, 'utf8')) as { bin?: unknown };

  assert.deepEqual(Object.keys(manifest.bin ?? {}), ['temrax']);
});

test('the command entry points to the module that names it', async () => {
  const manifest = JSON.parse(await readFile(manifestUrl, 'utf8')) as {
    bin: Record<string, string>;
  };
  const entryUrl = new URL(manifest.bin['temrax'] ?? '', manifestUrl);

  const entry = (await import(entryUrl.href)) as { CLI_NAME: string };

  assert.equal(entry.CLI_NAME, 'temrax');
  assert.equal(CLI_NAME, 'temrax');
});
