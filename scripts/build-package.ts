import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const packages = join(root, 'packages');
const directory = process.cwd();
if (dirname(directory) !== packages) throw new Error('Run prepack from a workspace package');
const compiler = fileURLToPath(
  new URL('./bin/tsc', import.meta.resolve('typescript/package.json')),
);
const scratch = mkdtempSync(join(tmpdir(), 'temrax-emit-'));
try {
  const config = join(scratch, 'tsconfig.json');
  writeFileSync(
    config,
    JSON.stringify({
      extends: join(root, 'tsconfig.json'),
      compilerOptions: {
        noEmit: false,
        noEmitOnError: true,
        declaration: true,
        rewriteRelativeImportExtensions: true,
        rootDir: packages,
        outDir: join(scratch, 'output'),
        typeRoots: [join(root, 'node_modules/@types')],
      },
      include: [directory.replaceAll('\\', '/') + '/src/**/*.ts'],
    }),
  );
  execFileSync(process.execPath, [compiler, '-p', config], { stdio: 'inherit', windowsHide: true });
  const output = join(directory, 'dist');
  rmSync(output, { recursive: true, force: true });
  cpSync(join(scratch, 'output', basename(directory)), output, { recursive: true });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
