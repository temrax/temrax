// Whose a kept result is. All projects of a user share the folder of the kept results, and two of
// them can hold the very same commit, so nothing in a result tells them apart. The command that
// keeps it writes the project's identity beside it, and `temrax observe` takes only its own.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { commonGitFolder, githubOrigin } from '@temrax/observer';

/** The file with the identity, in the folder of each kept job. */
export const PROJECT_FILE = 'project.json';

/** Digests only: the file names neither the project nor a folder of this computer. */
export interface ProjectIdentity {
  readonly schemaVersion: 1;
  /** `owner/name` of the GitHub origin, else the name that the call gave; in lower case. */
  readonly name: string | null;
  /**
   * The common Git folder of this clone. It still holds when the project gets another name. The real
   * path as the file system spells it, never folded: a volume can keep case on every platform.
   */
  readonly folder: string | null;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export async function projectIdentity(
  _platform: NodeJS.Platform,
  repository: string,
  given: string | null = null,
  git?: string,
): Promise<ProjectIdentity> {
  const name = (await githubOrigin(repository, git)) ?? given;
  const folder = await commonGitFolder(repository, git)
    .then((path) => realpathSync.native(path))
    .catch(() => null);
  return {
    schemaVersion: 1,
    name: name === null ? null : sha256(name.toLowerCase()),
    folder: folder === null ? null : sha256(folder),
  };
}

/** Whether the text of an identity file names this project: by its name, or as the same clone. */
export function namesProject(text: string, { name, folder }: ProjectIdentity): boolean {
  let kept;
  try {
    kept = JSON.parse(text);
  } catch {
    return false;
  }
  if (kept?.schemaVersion !== 1) return false;
  return (name !== null && kept.name === name) || (folder !== null && kept.folder === folder);
}
