// What `temrax init` says about test reports in the checkout: Git has to ignore them, because a
// checkout with files that are neither committed nor ignored is refused. Nothing is said about
// those Git ignores already.
import { execFile } from 'node:child_process';
import type { TestCommandConfig } from '@temrax/schema/config';
import { gitEnvironment, gitSettings, type GitRepository } from '@temrax/verify';
import { below, requiredModules, RUN_FOLDER } from './commands/patterns.ts';

const MODULE = '{module}/';

/** The `paths` that Git ignores by the rules of the project; none when Git cannot say. */
function ignoredBy(target: GitRepository, paths: readonly string[]): Promise<ReadonlySet<string>> {
  // This command refuses literal pathspecs. A path that begins with `./` has no other meaning.
  const { GIT_LITERAL_PATHSPECS: _, ...env } = gitEnvironment();
  return new Promise((resolve) => {
    const child = execFile(
      target.git,
      [...gitSettings, 'check-ignore', '--no-index', '-z', '--stdin'],
      { cwd: target.repository, env, windowsHide: true },
      (_error, stdout) => resolve(new Set(stdout.split('\0').map((path) => path.slice(2)))),
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(paths.map((path) => `./${path}\0`).join(''));
  });
}

/** One report file that the pattern `files` names in each of the folders. */
const examples = (files: string, folders: readonly string[]) =>
  folders.map((folder) =>
    [folder, files.replaceAll('**/', '').replaceAll('*', 'x')].filter((part) => part !== '.'),
  );

/** The report places that Git does not ignore yet, in words. `paths` are the tracked files. */
export async function unignoredReports(
  target: GitRepository | null,
  commands: readonly TestCommandConfig[],
  paths: readonly string[],
): Promise<readonly string[]> {
  const places = commands.flatMap(({ cwd = '.', reports }) =>
    (reports === 'stdout' ? [] : reports)
      .filter(({ files }) => !files.startsWith(RUN_FOLDER))
      .map((place) => {
        const inModules = place.files.startsWith(MODULE);
        const files = inModules ? place.files.slice(MODULE.length) : place.files;
        const modules = inModules ? requiredModules(place, below(cwd, paths)) : [];
        const folder = cwd === '.' ? '' : ` in "${cwd}"`;
        return {
          text: `"${files}"${inModules ? ' of each module' : ''}${folder}`,
          files: examples(files, modules.length > 0 ? modules : ['.']).map((parts) =>
            [...(cwd === '.' ? [] : [cwd]), ...parts].join('/'),
          ),
        };
      }),
  );
  const ignored = target
    ? await ignoredBy(
        target,
        places.flatMap(({ files }) => files),
      )
    : null;
  return places
    .filter(({ files }) => !ignored || files.some((file) => !ignored.has(file)))
    .map(({ text }) => text);
}
