import { readFile } from 'node:fs/promises';
import { parseResult } from '@temrax/schema';
import type { Result } from '@temrax/schema';

export type CoreRefusalCode =
  'file_read_failed' | 'invalid_encoding' | 'unsupported_external_version';
export class CoreRefusal extends Error {
  readonly code: CoreRefusalCode;
  constructor(code: CoreRefusalCode) {
    super(code);
    this.name = 'CoreRefusal';
    this.code = code;
  }
}
export type ResultFileReader = (path: string) => Promise<Uint8Array>;

export function readResultMessage(text: string): Result {
  return parseResult(text);
}

export async function readResultFile(
  path: string,
  reader: ResultFileReader = readFile,
): Promise<Result> {
  let bytes: Uint8Array;
  try {
    bytes = await reader(path);
  } catch {
    throw new CoreRefusal('file_read_failed');
  }
  let text: string;
  try {
    if (!(bytes instanceof Uint8Array)) throw new Error('Expected bytes');
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.startsWith('\uFEFF')) throw new Error('Unexpected byte order mark');
  } catch {
    throw new CoreRefusal('invalid_encoding');
  }
  return parseResult(text);
}

/** Obtained from the artifact or the same live client session, never guessed from config. */
export interface ExternalObservation {
  readonly version: string;
}
export interface ExternalFormat<T> {
  readonly version: string;
  /** Validate the schema, including its embedded version marker when one exists. */
  readonly decode: (text: string) => T;
}
export function decodeExternalFormat<T>(
  observation: ExternalObservation,
  text: string,
  formats: readonly ExternalFormat<T>[],
): T {
  const selected = formats.find((format) => format.version === observation.version);
  if (!selected) throw new CoreRefusal('unsupported_external_version');
  return selected.decode(text);
}
