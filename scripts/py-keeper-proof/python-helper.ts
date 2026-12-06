// The proof's helper provider. `adapter.ts` points the imports that the unchanged Windows adapter
// (packages/supervisor/src/windows/index.ts) makes of './compiler.ts', '../artifact.ts' and
// 'node:child_process' to this module. The adapter then runs keeper.py on the pinned python.exe
// wherever it would run the compiled keeper.exe; everything else of the adapter stays as shipped,
// including the folder check, the artifact record of each job and every inspection rule.
import * as child from 'node:child_process';
import type {
  ChildProcess,
  SpawnOptions,
  SpawnSyncOptionsWithStringEncoding,
  SpawnSyncReturns,
} from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ArtifactRecord, HelperArtifact } from '../../packages/supervisor/src/artifact.ts';

export { readArtifactRecord, writeArtifactRecord } from '../../packages/supervisor/src/artifact.ts';
export { checkOwnedFolder } from '../../packages/supervisor/src/windows/compiler.ts';

/** The absolute path of the pinned python.exe; `run.ts` sets it before the adapter loads. */
export const PYTHON_VARIABLE = 'TEMRAX_PY_KEEPER_PYTHON';
export const keeperScript = fileURLToPath(new URL('./keeper.py', import.meta.url));
const configured = process.env[PYTHON_VARIABLE];
if (!configured) throw new Error(PYTHON_VARIABLE + ' is not set');
const python: string = configured;
/** How python.exe runs the keeper: isolated, without `site`, without writing bytecode. */
export const keeperPrefix: readonly string[] = ['-I', '-S', '-B', keeperScript];

const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
/** The helper version a job records: python.exe and keeper.py together. */
function version(): string {
  return digest(digest(readFileSync(python)) + '\n' + digest(readFileSync(keeperScript)));
}
const expected = version();

export const windowsBuilder = { variant: 'win32-x64-python', executable: 'python.exe' };

export function provision(): HelperArtifact {
  return { path: python, sha256: expected, key: expected };
}

/** The one check before every helper call: the recorded version is this runtime and script. */
export function checkedHelper(artifact: ArtifactRecord): string {
  if (artifact.path !== python || artifact.sha256 !== expected || version() !== expected)
    throw new Error('artifact-unavailable');
  return python;
}

export function useArtifact(artifact: HelperArtifact): void {
  checkedHelper(artifact);
}

export function releaseArtifact(): void {}

const argumentsFor = (file: string, args: readonly string[]) =>
  file === python ? [...keeperPrefix, ...args] : [...args];

export function spawn(file: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  return child.spawn(file, argumentsFor(file, args), options);
}

export function spawnSync(
  file: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string> {
  return child.spawnSync(file, argumentsFor(file, args), options);
}
