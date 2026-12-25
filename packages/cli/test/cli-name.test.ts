import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { USAGE } from '../src/cli.ts';
import { CLI_NAME, NEEDED_NODE, olderNode } from '../src/main.ts';
import { EXIT } from '../src/outcome.ts';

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

test('an older Node.js hears which one Temrax needs, and the manifest names the same', async () => {
  const manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
  assert.equal(manifest.engines.node, `>=${NEEDED_NODE}`);
  for (const version of ['18.20.8', '20.20.0', '22.24.0', '24.9.0', '24.11.1'])
    assert.match(
      olderNode(version) ?? '',
      new RegExp(
        `^Temrax needs Node\\.js 24\\.12 or newer; this is ${version}\\. Install it from `,
        'u',
      ),
    );
  for (const version of ['24.12.0', '24.14.0', '25.0.0', '26.13.1', process.versions.node])
    assert.equal(olderNode(version), null, version);
});

test('an older Node.js can read the entry, and it ends as a refused call', async () => {
  const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
  // What such a version loads with the file has to be nothing, or its own error comes first.
  assert.doesNotMatch(source, /^(?:import|export .* from)\b/mu);
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const on = (version: string, ...argv: readonly string[]) => {
    const versions = `{ value: { ...process.versions, node: '${version}' } }`;
    const pretend = `data:text/javascript,Object.defineProperty(process, 'versions', ${versions})`;
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ['--import', pretend, entry, ...argv],
      { encoding: 'utf8', input: '' },
    );
    return { status, stdout, stderr };
  };
  const refused = { status: EXIT.refused, stdout: '', stderr: `${olderNode('24.11.1')}\n` };
  assert.deepEqual(on('24.11.1', '--help'), refused);
  assert.deepEqual(on('24.11.1', 'observe', 'show'), refused);
  // The hook of a client never disturbs it.
  const silent = { status: 0, stdout: '', stderr: '' };
  assert.deepEqual(on('24.11.1', 'observe', 'hook', '--client', 'claude-code'), silent);
  const enough = on('24.12.0', '--help');
  assert.deepEqual([enough.status, enough.stderr], [0, '']);
  assert.ok(enough.stdout.startsWith(USAGE), enough.stdout);
});
