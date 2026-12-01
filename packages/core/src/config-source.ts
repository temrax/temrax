import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { ConfigRefusal } from '@temrax/schema/config';

export type ConfigSource =
  | { readonly kind: 'installation'; readonly directory: string }
  | { readonly kind: 'base'; readonly repository: string; readonly commit: string };

export function validateConfigSource(source: ConfigSource): void {
  if (typeof source !== 'object' || source === null) throw new ConfigRefusal('unsupported_source');
  if (
    source.kind === 'installation' &&
    typeof source.directory === 'string' &&
    isAbsolute(source.directory) &&
    Object.keys(source).every((key) => ['kind', 'directory'].includes(key))
  )
    return;
  if (
    source.kind === 'base' &&
    typeof source.repository === 'string' &&
    isAbsolute(source.repository) &&
    typeof source.commit === 'string' &&
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(source.commit) &&
    Object.keys(source).every((key) => ['kind', 'repository', 'commit'].includes(key))
  )
    return;
  throw new ConfigRefusal('unsupported_source');
}

function gitRead(repository: string, args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['--no-replace-objects', '-C', repository, ...args],
      { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(new ConfigRefusal('source_unavailable', 'project'));
        else resolve(stdout);
      },
    );
  });
}

async function readBase(source: Extract<ConfigSource, { kind: 'base' }>): Promise<Buffer> {
  const type = await gitRead(source.repository, ['cat-file', '-t', source.commit]);
  if (type.toString('utf8').trim() !== 'commit') throw new ConfigRefusal('unsupported_source');
  const entry = await gitRead(source.repository, [
    'ls-tree',
    '-z',
    source.commit,
    '--',
    'temrax.config.json',
  ]);
  const object = /^100(?:644|755) blob ([0-9a-f]{40}|[0-9a-f]{64})\ttemrax\.config\.json\0$/u.exec(
    entry.toString('utf8'),
  )?.[1];
  if (!object) throw new ConfigRefusal('source_unavailable', 'project');
  return gitRead(source.repository, ['cat-file', 'blob', object]);
}

export async function readConfigSource(source: ConfigSource): Promise<string> {
  validateConfigSource(source);
  let bytes: Buffer;
  try {
    bytes =
      source.kind === 'base'
        ? await readBase(source)
        : await readFile(join(source.directory, 'temrax.config.json'));
  } catch (error) {
    if (error instanceof ConfigRefusal) throw error;
    throw new ConfigRefusal('source_unavailable', 'project');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ConfigRefusal('invalid_document', 'project');
  }
}
