// G's collection of job V's artifacts in the queue run (stage 1b, row M7.6a): the artifacts of G's
// own run, listed through the run's own artifact list (never by a name or ID V reported), each read
// in memory by the archive reader and handed to the gate's admission with its manifest and record
// files. An artifact the list names for another run or head, an expired one, or an archive the
// reader refuses, is handed on as `unreadable`; the admission decides what that means. Every other
// artifact of the run (G's own, earlier attempts' of other names) is not read.
import { CiRefusal } from '@temrax/core/ci';
import { archiveLimits, manifestName, readArchive } from './archive.ts';
import type { ActionsApi } from './github.ts';

/** The name prefix of V's artifacts; the attempt follows (`temrax-verify-<attempt>`). */
export const verifyArtifactPrefix = 'temrax-verify-';
/** The name prefix of P's plan artifacts; the attempt follows (`temrax-plan-<attempt>`). */
export const planArtifactPrefix = 'temrax-plan-';
/** The name prefix of G's history artifacts; the attempt follows (`temrax-history-<attempt>`). */
export const historyArtifactPrefix = 'temrax-history-';

/** One artifact of V, as the gate's admission takes it. */
export interface CollectedArtifact {
  readonly name: string;
  readonly content:
    { readonly manifest: string; readonly files: ReadonlyMap<string, Uint8Array> } | 'unreadable';
}

const evidenceName = /^evidence\/([0-9a-f]{64})$/u;
const exactUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The manifest text and the record files by digest, or `unreadable`. */
function contentOf(bytes: Uint8Array): CollectedArtifact['content'] {
  let files: ReadonlyMap<string, Uint8Array>;
  try {
    files = readArchive(bytes);
  } catch (error) {
    if (error instanceof CiRefusal) return 'unreadable';
    throw error;
  }
  const manifestBytes = files.get(manifestName);
  if (manifestBytes === undefined) return 'unreadable';
  let manifest: string;
  try {
    manifest = exactUtf8.decode(manifestBytes);
  } catch {
    return 'unreadable';
  }
  const records = new Map<string, Uint8Array>();
  for (const [name, file] of files) {
    if (name === manifestName) continue;
    const digest = evidenceName.exec(name)?.[1];
    if (digest === undefined) return 'unreadable';
    records.set(digest, file);
  }
  return { manifest, files: records };
}

/**
 * The artifacts of run `run` (its ID and head, the group commit Q) whose names start with V's
 * prefix, each with its content or `unreadable`. A listing that refuses throws; the caller turns
 * that into its own refusal.
 */
export function collectVerifyArtifacts(
  api: ActionsApi,
  run: { readonly id: string; readonly head: string },
): Promise<CollectedArtifact[]> {
  return collectRunArtifacts(api, run, verifyArtifactPrefix);
}

/**
 * The artifacts of run `run` whose names start with P's prefix, by the same rules. G binds the one
 * it takes by the digest of its manifest, which P's job output names: V can upload an artifact of
 * that prefix in the same run, but not one with P's manifest and other records.
 */
export function collectPlanArtifacts(
  api: ActionsApi,
  run: { readonly id: string; readonly head: string },
): Promise<CollectedArtifact[]> {
  return collectRunArtifacts(api, run, planArtifactPrefix);
}

/** One history artifact of a preceding group, separating expired artifacts from unreadable ones. */
export interface HistoryArtifact {
  readonly name: string;
  readonly content:
    | { readonly manifest: string; readonly files: ReadonlyMap<string, Uint8Array> }
    | 'expired'
    | 'unreadable';
}

/**
 * The artifacts of run `run` whose names start with G's history prefix, by the same rules: those a
 * later run's G reads from its donor run (row M7.6b). Binding checks (`run` and `head`) run before
 * `expired`, so a misbound expired artifact stays `unreadable` rather than `expired`.
 */
export async function collectHistoryArtifacts(
  api: ActionsApi,
  run: { readonly id: string; readonly head: string },
): Promise<HistoryArtifact[]> {
  const listed = await api.runArtifacts(run.id);
  const collected: HistoryArtifact[] = [];
  for (const artifact of listed) {
    if (!artifact.name.startsWith(historyArtifactPrefix)) continue;
    if (artifact.run !== run.id || artifact.head !== run.head) {
      collected.push({ name: artifact.name, content: 'unreadable' });
      continue;
    }
    if (artifact.expired) {
      collected.push({ name: artifact.name, content: 'expired' });
      continue;
    }
    if (artifact.size > archiveLimits.total) {
      collected.push({ name: artifact.name, content: 'unreadable' });
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await api.artifactArchive(artifact.id, archiveLimits.total);
    } catch (error) {
      if (error instanceof CiRefusal) {
        collected.push({ name: artifact.name, content: 'unreadable' });
        continue;
      }
      throw error;
    }
    collected.push({ name: artifact.name, content: contentOf(bytes) });
  }
  return collected;
}

async function collectRunArtifacts(
  api: ActionsApi,
  run: { readonly id: string; readonly head: string },
  prefix: string,
): Promise<CollectedArtifact[]> {
  const listed = await api.runArtifacts(run.id);
  const collected: CollectedArtifact[] = [];
  for (const artifact of listed) {
    if (!artifact.name.startsWith(prefix)) continue;
    if (
      artifact.run !== run.id ||
      artifact.head !== run.head ||
      artifact.expired ||
      artifact.size > archiveLimits.total
    ) {
      collected.push({ name: artifact.name, content: 'unreadable' });
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await api.artifactArchive(artifact.id, archiveLimits.total);
    } catch (error) {
      if (error instanceof CiRefusal) {
        collected.push({ name: artifact.name, content: 'unreadable' });
        continue;
      }
      throw error;
    }
    collected.push({ name: artifact.name, content: contentOf(bytes) });
  }
  return collected;
}
