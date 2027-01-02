import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Builds one workspace package for npm: .js and .d.ts under dist/. The package is checked and built
// with TypeScript 7.x. Its declarations are compared with those of the reference compiler 5.9.3;
// when they differ, the whole build comes from 5.9.3 instead.

const root = fileURLToPath(new URL('../', import.meta.url));
const packages = join(root, 'packages');

export interface Compiler {
  readonly name: string;
  readonly version: string;
  readonly bin: string;
}

export interface BuildRecord {
  readonly folder: string;
  readonly checkedWith: string;
  readonly referenceVersion: string;
  readonly declarations: number;
  readonly declarationsMatch: boolean;
  readonly differing: readonly string[];
  readonly builtWith: string;
}

function compiler(name: 'typescript' | 'typescript-5.9'): Compiler {
  const manifest = import.meta.resolve(name + '/package.json');
  const { version } = JSON.parse(readFileSync(fileURLToPath(manifest), 'utf8')) as {
    version: string;
  };
  return { name, version, bin: fileURLToPath(new URL('./bin/tsc', manifest)) };
}

export const primaryCompiler = (): Compiler => compiler('typescript');
export const referenceCompiler = (): Compiler => compiler('typescript-5.9');

function emit(tool: Compiler, directory: string, scratch: string): string {
  const output = join(scratch, tool.version, 'output');
  const config = join(scratch, tool.version + '.tsconfig.json');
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
        outDir: output,
        typeRoots: [join(root, 'node_modules/@types')],
      },
      include: [directory.replaceAll('\\', '/') + '/src/**/*.ts'],
    }),
  );
  execFileSync(process.execPath, [tool.bin, '-p', config], { stdio: 'inherit' });
  return join(output, basename(directory));
}

function declarationFiles(output: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const entry of readdirSync(output, { recursive: true, encoding: 'utf8' }).sort())
    if (entry.endsWith('.d.ts'))
      files.set(entry.replaceAll('\\', '/'), readFileSync(join(output, entry)));
  return files;
}

/** Lists every declaration file that is missing on one side or differs in its bytes. */
export function compareDeclarations(primary: string, reference: string): string[] {
  const left = declarationFiles(primary);
  const right = declarationFiles(reference);
  const names = [...new Set([...left.keys(), ...right.keys()])].sort();
  return names.filter((name) => {
    const a = left.get(name);
    const b = right.get(name);
    return a === undefined || b === undefined || !a.equals(b);
  });
}

/** Copy the notices and CLI assets that the TypeScript compilers leave out. */
export function copyPackageFiles(directory: string, output: string): void {
  for (const file of ['LICENSE', 'NOTICE']) cpSync(join(root, file), join(output, file));
  if (basename(directory) !== 'cli') return;
  const page = join('src', 'ui', 'page');
  cpSync(join(directory, page), join(output, page), { recursive: true });
  cpSync(join(directory, 'src', 'conda-owner.js'), join(output, 'src', 'conda-owner.js'));
}

export async function buildPackage(directory: string): Promise<BuildRecord> {
  if (dirname(directory) !== packages) throw new Error('Build a workspace package only');
  const primary = primaryCompiler();
  const reference = referenceCompiler();
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-emit-'));
  try {
    const built = emit(primary, directory, scratch);
    const checked = emit(reference, directory, scratch);
    const differing = compareDeclarations(built, checked);
    const chosen = differing.length === 0 ? primary : reference;
    const output = join(directory, 'dist');
    rmSync(output, { recursive: true, force: true });
    cpSync(differing.length === 0 ? built : checked, output, { recursive: true });
    copyPackageFiles(directory, output);
    if (basename(directory) === 'supervisor') {
      const { buildLinuxKeepers } = await import('./linux-keeper.ts');
      await buildLinuxKeepers(output, scratch);
    }
    const record: BuildRecord = {
      folder: basename(directory),
      checkedWith: primary.version,
      referenceVersion: reference.version,
      declarations: declarationFiles(built).size,
      declarationsMatch: differing.length === 0,
      differing,
      builtWith: chosen.version,
    };
    process.stderr.write(
      `build ${record.folder}: ${record.declarations} declarations of TypeScript ${primary.version} ` +
        (record.declarationsMatch
          ? `equal ${reference.version}`
          : `differ from ${reference.version} in ${differing.join(', ')}`) +
        `; built with ${chosen.version}\n`,
    );
    return record;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const directory = process.cwd();
  if (dirname(directory) !== packages) throw new Error('Run prepack from a workspace package');
  await buildPackage(directory);
}
