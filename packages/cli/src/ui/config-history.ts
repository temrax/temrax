// The configuration that a project had when each change landed on it. A role that stood nowhere in it
// could not run, which proves more than a missing record does.
import { resolveConfig, type EffectiveConfig } from '@temrax/core/config';
import { blobsAt, GitReadFailure, recordBlobs } from '@temrax/observer';

/** By commit. A commit without a configuration, or with one that nobody can read, has no entry. */
export type ConfigHistory = ReadonlyMap<string, EffectiveConfig>;

/** Reads each version of the file once, however many commits hold it. */
export async function configHistory(
  repository: string,
  commits: readonly string[],
): Promise<ConfigHistory> {
  const history = new Map<string, EffectiveConfig>();
  const wanted = [...new Set(commits)];
  try {
    const blobs = await blobsAt(repository, wanted, 'temrax.config.json');
    const uniqueBlobs = [...new Set(blobs.filter((blob): blob is string => blob !== null))];
    let contents: readonly (string | null)[];
    try {
      contents = await recordBlobs(repository, uniqueBlobs);
    } catch (error) {
      if (!(error instanceof GitReadFailure)) throw error;
      const single: (string | null)[] = [];
      for (const blob of uniqueBlobs) {
        try {
          single.push((await recordBlobs(repository, [blob]))[0] ?? null);
        } catch (singleError) {
          if (!(singleError instanceof GitReadFailure)) throw singleError;
          single.push(null);
        }
      }
      contents = single;
    }
    const versions = new Map<string, EffectiveConfig | null>();
    for (const [index, blob] of uniqueBlobs.entries()) {
      const text = contents[index] ?? null;
      versions.set(blob, text === null ? null : configOf(text));
    }
    for (const [index, blob] of blobs.entries()) {
      if (blob === null) continue;
      const config = versions.get(blob);
      if (config) history.set(wanted[index]!, config);
    }
  } catch (error) {
    // Without Git's answer nothing is proven, and the page says so as before.
    if (!(error instanceof GitReadFailure)) throw error;
  }
  return history;
}

function configOf(project: string): EffectiveConfig | null {
  try {
    return resolveConfig({ project });
  } catch {
    return null;
  }
}
