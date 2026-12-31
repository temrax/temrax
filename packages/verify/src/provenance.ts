// Checkers, rules and plugins never come from the candidate (REQ-PROD-013, REQ-STACK-005, record
// 0009 decision 1, claim 11). The configuration that plans is the base's blob, read from Git; the
// verifier, the stack adapter, runner plugins and the Git executable resolve outside the candidate's
// working tree, compared by the real paths the operating system reports.
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConfigRefusal,
  configurationAnswer,
  configurationQuestion,
  resolveConfig,
  type EffectiveConfig,
  type NoConfiguration,
} from '@temrax/core/config';
import { evidenceSettings, type EvidenceSettings } from '@temrax/core/evidence';
import { sha256 } from './canonical.ts';
import { askObjects, type GitRepository } from './git.ts';
import { VerifyRefusal } from './refusal.ts';

/** Where this installation of the verifier lives. */
export const verifierLocation = fileURLToPath(new URL('.', import.meta.url));

/** `cache` is a folder verification keeps derived data in (the graph cache). */
export type CheckerRole = 'verifier' | 'adapter' | 'plugin' | 'git' | 'cache';
export interface CheckerSource {
  readonly role: CheckerRole;
  /** A full path to a file or folder of the trusted installation. */
  readonly location: string;
}

// Windows and macOS compare names without case by default.
const foldsCase = process.platform === 'win32' || process.platform === 'darwin';

function realLocation(location: string): string {
  if (!isAbsolute(location)) throw new VerifyRefusal('unresolvable_source');
  try {
    const real = realpathSync.native(location);
    return foldsCase ? real.toLowerCase() : real;
  } catch {
    throw new VerifyRefusal('unresolvable_source');
  }
}

function isWithin(location: string, folder: string): boolean {
  const path = relative(folder, location);
  return path === '' || !(path === '..' || path.startsWith('..' + sep) || isAbsolute(path));
}

/**
 * Refuses `candidate_source` when any checker resolves to the candidate's working tree, below it
 * or to a folder that holds it, and `unresolvable_source` when the candidate or a checker has no real path.
 */
export function checkProvenance(candidate: string, sources: readonly CheckerSource[]): void {
  const folder = realLocation(candidate);
  for (const source of sources) {
    const location = realLocation(source.location);
    if (isWithin(location, folder) || isWithin(folder, location))
      throw new VerifyRefusal('candidate_source');
  }
}

export interface BaseConfiguration {
  /** SHA-256 of the configuration bytes at the base. */
  readonly digest: string;
  readonly config: EffectiveConfig;
  readonly settings: EvidenceSettings;
}

/**
 * The bytes of `temrax.config.json` at a commit, each object on the way checked against its ID. A
 * command asks Git once for a configuration that is there and checks the answer at every use.
 */
export async function configurationBytes(
  target: GitRepository,
  commit: string,
): Promise<Buffer | NoConfiguration> {
  const answer = await askObjects(
    target,
    [commit],
    ['cat-file', '--batch'],
    configurationQuestion(commit),
    (found) => typeof configurationAnswer(commit, found) !== 'string',
  );
  return configurationAnswer(commit, answer);
}

/**
 * The configuration that plans: `temrax.config.json` in the base commit, read from Git and never
 * from the working tree, so a candidate cannot change the rules that check it.
 */
export async function baseConfiguration(
  target: GitRepository,
  base: string,
): Promise<BaseConfiguration> {
  const bytes = await configurationBytes(target, base);
  if (bytes === 'no_object' || bytes === 'no_commit' || bytes === 'changed_commit')
    throw new ConfigRefusal('unsupported_source');
  if (bytes === 'no_file') throw new ConfigRefusal('source_unavailable', 'project');
  if (typeof bytes === 'string') throw new VerifyRefusal('git_failed');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ConfigRefusal('invalid_document', 'project');
  }
  const config = resolveConfig({ project: text });
  return { digest: sha256(bytes), config, settings: evidenceSettings(config) };
}
