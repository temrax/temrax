// Whose a kept result is. All projects of a user share the folder of the kept results, and two of
// them can hold the very same commit, so nothing in a result tells them apart. The command that
// keeps it writes the project's identity beside it, and `temrax observe` takes only its own.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { CliRefusal } from './outcome.ts';
import { githubSite, publicHost } from './github-site.ts';
import {
  commonGitFolder,
  githubOrigin,
  hostedOrigin,
  observerProgram,
  originProject,
} from '@temrax/observer';

/** The file with the identity, in the folder of each kept job. */
export const PROJECT_FILE = 'project.json';

/** Digests only: the file names neither the project nor a folder of this computer. */
export interface ProjectIdentity {
  readonly schemaVersion: 1;
  /** The hosted project, or a legacy case-insensitive GitHub or supplied name. */
  readonly name: string | null;
  /**
   * The common Git folder of this clone. It still holds when the project gets another name. The real
   * path as the file system spells it, never folded: a volume can keep case on every platform.
   */
  readonly folder: string | null;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

async function localGithubSite(repository: string, git: string) {
  return githubSite({ repository, git }, 'local').catch((error: unknown) => {
    if (error instanceof CliRefusal && error.code === 'github_host_unavailable') return null;
    throw error;
  });
}

/** Keep local observation usable without a Git remote. Only a pinned Enterprise host can supply links. */
export async function observedSite(repository: string, git = observerProgram(repository, 'git')) {
  if (!git) return { host: publicHost, name: null };
  // The local page still explains a broken checkout. No platform call uses this fallback.
  const site = await localGithubSite(repository, git);
  if (!site) return { host: publicHost, name: null };
  return site.host === publicHost
    ? { host: publicHost, name: await githubOrigin(repository, git) }
    : site;
}

export async function projectIdentity(
  _platform: NodeJS.Platform,
  repository: string,
  given: string | null = null,
  git?: string,
  knownSite?: Awaited<ReturnType<typeof observedSite>>,
  knownCommonDir?: string,
): Promise<ProjectIdentity> {
  let site: Awaited<ReturnType<typeof observedSite>>;
  let origin: Awaited<ReturnType<typeof hostedOrigin>>;
  if (knownSite !== undefined) {
    site = knownSite;
    origin =
      site.host === publicHost && site.name === null ? await hostedOrigin(repository, git) : null;
  } else {
    const program = git ?? observerProgram(repository, 'git');
    const local = program ? await localGithubSite(repository, program) : null;
    if (!local) {
      site = { host: publicHost, name: null };
      origin = program ? await hostedOrigin(repository, program) : null;
    } else if (local.host === publicHost) {
      const parsed = await originProject(repository, program);
      site = { host: publicHost, name: parsed.github };
      origin = parsed.hosted;
    } else {
      site = local;
      origin = null;
    }
  }
  const name = origin
    ? JSON.stringify(origin)
    : site.name !== null
      ? (site.host === publicHost ? '' : site.host + '/') + site.name.toLowerCase()
      : given !== null
        ? (site.host === publicHost ? '' : site.host + '/') + given.toLowerCase()
        : null;
  const folder =
    knownCommonDir !== undefined
      ? (() => {
          try {
            return realpathSync.native(knownCommonDir);
          } catch {
            return null;
          }
        })()
      : await commonGitFolder(repository, git)
          .then((path) => realpathSync.native(path))
          .catch(() => null);
  return {
    schemaVersion: 1,
    name: name === null ? null : sha256(name),
    folder: folder === null ? null : sha256(origin ? JSON.stringify([origin, folder]) : folder),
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
