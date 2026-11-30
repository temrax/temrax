import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const packages = fileURLToPath(new URL('../../', import.meta.url));
const compiler = fileURLToPath(
  new URL('./bin/tsc', import.meta.resolve('typescript/package.json')),
);

// Use the same resolver as the build, including type imports and relative imports across packages.
test('the bench consumes the suite format and adapters and neither imports back', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'temrax-directions-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const folders = await readdir(packages, { withFileTypes: true });
  const workspace = new Set(
    folders.filter((folder) => folder.isDirectory()).map((folder) => folder.name),
  );
  for (const [source, expected] of Object.entries({
    bench: ['suite-format', 'vcs-local'],
    'suite-format': [],
    'vcs-local': [],
  })) {
    const config = join(scratch, source + '.json');
    await writeFile(
      config,
      JSON.stringify({
        extends: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)),
        compilerOptions: { types: [] },
        include: [],
        files: (await readdir(join(packages, source, 'src'), { recursive: true }))
          .filter((name) => name.endsWith('.ts'))
          .map((name) => join(packages, source, 'src', name)),
      }),
    );
    const files = execFileSync(process.execPath, [compiler, '-p', config, '--listFilesOnly'], {
      encoding: 'utf8',
    });
    const reached = new Set<string>();
    for (const file of files.trim().split(/\r?\n/)) {
      const path = relative(packages, file);
      const folder = path.split(sep)[0]!;
      if (!isAbsolute(path) && workspace.has(folder) && folder !== source) reached.add(folder);
    }
    assert.deepEqual([...reached].sort(), expected, source);
  }
});
