import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, parse } from 'node:path';
import { ConfigRefusal } from '@temrax/schema/config';

export type ConfigSource =
  | { readonly kind: 'installation'; readonly directory: string }
  | {
      readonly kind: 'base';
      readonly repository: string;
      readonly commit: string;
      readonly gitExecutable: string;
    };

function isFullyQualified(value: unknown): value is string {
  if (typeof value !== 'string' || !isAbsolute(value)) return false;
  // On Windows a lone root separator still depends on the launcher's current drive.
  return process.platform !== 'win32' || parse(value).root.length > 1;
}

export function validateConfigSource(source: ConfigSource): void {
  if (typeof source !== 'object' || source === null) throw new ConfigRefusal('unsupported_source');
  if (
    source.kind === 'installation' &&
    isFullyQualified(source.directory) &&
    Object.keys(source).every((key) => ['kind', 'directory'].includes(key))
  )
    return;
  if (
    source.kind === 'base' &&
    isFullyQualified(source.repository) &&
    isFullyQualified(source.gitExecutable) &&
    typeof source.commit === 'string' &&
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(source.commit) &&
    Object.keys(source).every((key) =>
      ['kind', 'repository', 'commit', 'gitExecutable'].includes(key),
    )
  )
    return;
  throw new ConfigRefusal('unsupported_source');
}

type BaseSource = Extract<ConfigSource, { kind: 'base' }>;

function gitEnvironment(): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  return {
    ...inherited,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
  };
}

function gitRead(source: BaseSource, args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      source.gitExecutable,
      ['--no-replace-objects', '-C', source.repository, ...args],
      { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, env: gitEnvironment(), windowsHide: true },
      (error, stdout) => {
        if (error) reject(new ConfigRefusal('source_unavailable', 'project'));
        else resolve(stdout);
      },
    );
  });
}

async function readBase(source: BaseSource): Promise<Buffer> {
  const type = await gitRead(source, ['cat-file', '-t', source.commit]);
  if (type.toString('utf8').trim() !== 'commit') throw new ConfigRefusal('unsupported_source');
  const resolved = await gitRead(source, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    source.commit + '^{commit}',
  ]);
  if (resolved.toString('utf8').trim() !== source.commit)
    throw new ConfigRefusal('unsupported_source');
  const entry = await gitRead(source, ['ls-tree', '-z', source.commit, '--', 'temrax.config.json']);
  const object = /^100(?:644|755) blob ([0-9a-f]{40}|[0-9a-f]{64})\ttemrax\.config\.json\0$/u.exec(
    entry.toString('utf8'),
  )?.[1];
  if (!object) throw new ConfigRefusal('source_unavailable', 'project');
  return gitRead(source, ['cat-file', 'blob', object]);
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
