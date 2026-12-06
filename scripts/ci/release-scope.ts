// Decides whether a pull request can change what the CI job `release-dry-run` checks.
//
//   node scripts/ci/release-scope.ts
//
// Environment: BASE_SHA and HEAD_SHA (the base and head commits of the pull request) and
// GITHUB_OUTPUT (set by GitHub Actions). The job packs the release set, dry-runs the publication
// and runs the suite against the packed packages, so it can only find something when the pull
// request changes anything below `packages/` (sources, and the tests, fixtures and test support the
// suite runs), the manifests and lock file, the build configuration, the release tooling, or the
// job itself. A pull request that touches only docs, other scripts or other workflows leaves it
// nothing to find.
//
// The answer is `relevant=false` only when the pull request's own change list (base to head, with
// renames split into a delete and an add, so both paths are read) is readable, non-empty and holds
// no relevant path. An empty list, a path that is not plain, and every error give `relevant=true`:
// the job runs. The job is not a required check, so a skip needs no stand-in result.
//
// Threat model: the external boundary is the change list of Git; each path is read exactly, and
// any doubt closes the path (the job runs).
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const FULL_SHA = /^[0-9a-f]{40}$/;

// Files outside `packages/` that the job reads or that define it.
const RELEASE_FILES: ReadonlySet<string> = new Set([
  'scripts/release.ts',
  'scripts/build-package.ts',
  'scripts/built-package-hooks.ts',
  'license',
  'notice',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'docs/delivery/releasing.md',
  '.github/workflows/ci.yml',
]);

export interface ScopeVerdict {
  readonly relevant: boolean;
  readonly reason: string;
}

function isPlainPath(path: string): boolean {
  return (
    path !== '' &&
    !path.startsWith('/') &&
    !path.includes('\\') &&
    !path.split('/').some((part) => part === '' || part === '.' || part === '..')
  );
}

/** Whether a changed path can change what `release-dry-run` checks. Case is ignored: a doubt runs. */
export function isReleaseRelevant(path: string): boolean {
  if (!isPlainPath(path)) return true;
  const lower = path.toLowerCase();
  const name = lower.slice(lower.lastIndexOf('/') + 1);
  if (RELEASE_FILES.has(lower)) return true;
  if (name === 'package.json' || /^tsconfig.*\.json$/.test(name)) return true;
  // Everything below `packages/` counts, tests included: `suite` runs `packages/<folder>/test/**`
  // against the packed packages, so a changed test, fixture or support file is an input of the job.
  return lower.startsWith('packages/');
}

/** Decides from the changed paths; `undefined` stands for a change list that could not be read. */
export function decideReleaseScope(paths: readonly string[] | undefined): ScopeVerdict {
  if (paths === undefined) return { relevant: true, reason: 'the change list is unreadable' };
  if (paths.length === 0) return { relevant: true, reason: 'the change list is empty' };
  const found = paths.find(isReleaseRelevant);
  return found === undefined
    ? { relevant: false, reason: `none of ${paths.length} changed paths is release-relevant` }
    : { relevant: true, reason: `${found} is release-relevant` };
}

/** The paths the pull request changes, `git diff base...head` without rename detection. */
export function changedPaths(
  base: string,
  head: string,
  git: (args: readonly string[]) => string,
): string[] {
  if (!FULL_SHA.test(base) || !FULL_SHA.test(head))
    throw new Error('the commits are not full SHAs');
  const output = git(['diff', '--name-only', '-z', '--no-renames', `${base}...${head}`]);
  return output.split('\0').filter((path) => path !== '');
}

function gitOutput(args: readonly string[]): string {
  return execFileSync('git', [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function main(): void {
  let verdict: ScopeVerdict;
  try {
    verdict = decideReleaseScope(
      changedPaths(process.env.BASE_SHA ?? '', process.env.HEAD_SHA ?? '', gitOutput),
    );
  } catch (error) {
    verdict = {
      relevant: true,
      reason: `the check failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  process.stdout.write(`release-scope: relevant=${verdict.relevant} (${verdict.reason})\n`);
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile !== undefined && outputFile !== '')
    appendFileSync(outputFile, `relevant=${verdict.relevant}\n`);
}

if (import.meta.main) main();
