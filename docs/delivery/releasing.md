# Releasing

How a Temrax version reaches npm. Nothing is published before the owner authorizes a release;
until then the packages stay `private` at version `0.0.0`, and the dry run in CI shows what a
publish would ship.

## What ships

The release set is the CLI package `temrax` and `@temrax/router` with every workspace package they
depend on, in one version (lockstep), each internal dependency pinned to that exact version. A
package ships `package.json`, its README, `dist/LICENSE`, `dist/NOTICE`, and per source module a
`.js` and a `.d.ts` file under `dist/src/`, plus the JSON files its exports name. No TypeScript
source, test or map ships. Only `temrax` has a binary, named `temrax`.

Every shipped manifest names the licence `Apache-2.0`, the repository with its package folder (npm
provenance requires the exact repository URL), the supported Node range and public access.

## Build (REQ-DIST-001)

`scripts/build-package.ts` builds one package with TypeScript 7 and, as reference, with 5.9.3.
When every declaration file of both compilers is byte-equal, the package ships the TypeScript 7
build; otherwise it ships the 5.9.3 build, and the build record lists the differing files. The
record of each package is part of `release.json` and of the dry-run output.

## Tooling

`node scripts/release.ts <verb>`; each verb builds its own command lines and refuses any other
argument.

| Verb                             | Effect                                                                                                                                                                       |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pack --out <dir>`               | checks the manifests, builds and packs the release set, checks every tarball against the file list derived from the sources, writes `<dir>/release.json` and prints the list |
| `publish --from <dir> --dry-run` | checks every tarball against `release.json`, runs `npm publish --dry-run` and compares npm's file list with the checked one                                                  |
| `suite --from <dir>`             | runs the tests of every shipped package with their sources replaced by the files of the packed tarballs                                                                      |
| `check-tag <tag>`                | refuses a tag that is not `v<x.y.z>`, a version the release set does not carry, `0.0.0`, a private package, or a version without a `CHANGELOG.md` section                    |
| `check-workflows`                | checks `release.yml` and `ci.yml` against the release rules below                                                                                                            |
| `version <x.y.z>`                | sets the release set to that version, pins internal dependencies to it and removes `private`                                                                                 |
| `publish --from <dir>`           | publishes the checked tarballs in dependency order; refuses private packages and npm older than 11.5.1                                                                       |

## Workflows

- `ci.yml` job `release-dry-run` (an obligation of `ci-gate`, not a required check of its own) runs
  `pack`, `publish --dry-run` and `suite` on a pull request or merge group that changes anything
  below `packages/` (the shipped sources and the package tests, fixtures and test support the suite
  runs), a manifest, the lock file or workspace file, build configuration, the release tooling or
  this job (the job `plan` decides with `scripts/ci/release-scope.ts` from the change list, and any
  doubt runs it), and on `main` in legacy mode, except for the push of a verified squash merge (next
  item). It holds no token and no OIDC permission. The modes are in [merge-queue.md](merge-queue.md).
- `ci.yml` job `tree-check` runs on a push to `main` in legacy mode only and reads only. When the pushed commit
  is the squash merge of a pull request, has exactly the tree of that pull request's head, contains
  the previous `main`, and the latest `CI` run of the pull request on that head succeeded, the push
  repeats a green run: only `static` and `secrets` (the history scan, which sees the new commit
  message) run, and every other job, the aggregators `test (…)` and `windows-test` included, is
  skipped and shows as skipped. Any doubt, such as no pull request, another tree or a missing or
  failed run, runs everything. Pull requests are unchanged. The decision is
  `scripts/ci/tree-check.ts`.
- `release.yml` runs only on a pushed tag `v*`. Job `build` checks that the tagged commit is on
  `main`, checks the tag, the workflows and the types, packs and dry-runs; job `suite` runs the
  suite against the packed tarballs on Node 24.12 and 26; job `publish` verifies the manifest digest
  from `build` and publishes. Only `publish` requests `id-token: write`; it runs on
  `ubuntu-latest` (trusted publishing needs GitHub-hosted runners) in the environment
  `npm-release`, installs no package tools and reads no secret. Every action is pinned to a commit.

## Release steps

1. The milestone is accepted.
2. A tooling pull request runs `version <x.y.z>`, `pnpm install --lockfile-only`, and adds the
   `CHANGELOG.md` section with the release items (guarantees, non-promises, qualified versions and
   platforms, gaps). Its merge commit on `main` is the release candidate.
3. The candidate gets the tag `v<x.y.z>-rc.<n>`. A release candidate tag does not publish.
4. On the owner's authorization, the tag `v<x.y.z>` goes on the same commit. `release.yml`
   publishes. Tags matching `v*` can be neither moved nor deleted.

## First publish

npm's documentation, read on 2026-12-01: a trusted publisher can only be configured for a package
that already exists on the registry. The page
[npm trust](https://docs.npmjs.com/cli/v12/commands/npm-trust), section "Prerequisites", states
that the package must already exist; the page
[Trusted publishing](https://docs.npmjs.com/trusted-publishers) configures the publisher in the
package's settings and names no other way. So the first version of each new package cannot be
published through trusted publishing without a token.

Before the first tag `v0.1.0` the owner:

1. creates the environment `npm-release` with a required reviewer and a deployment rule for tags
   `v*` (a workflow run that uses an environment that does not exist creates it unprotected);
2. publishes the first version of each package once by hand, from the tarballs the `build` job of
   that release run uploaded (`node scripts/release.ts publish --from <downloaded artifact>`, signed
   in to npm with two-factor authentication), and rejects the `publish` job of that run;
3. adds a trusted publisher to each package: organization `temrax`, repository `temrax`, workflow
   `release.yml`, environment `npm-release`;
4. sets each package to require two-factor authentication and disallow tokens.

From the second version on, `release.yml` publishes through trusted publishing; npm then adds
provenance on its own. The first, hand-published version has no provenance.
