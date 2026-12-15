# Releasing

How a Temrax version reaches npm. Nothing is published before the owner authorizes a release;
until then the packages stay `private` at version `0.0.0`. A release candidate packs and tests
exactly what a release would ship and publishes nothing.

## What ships

The release set is the CLI package `temrax` and `@temrax/router` with every workspace package they
depend on, through `dependencies` and `optionalDependencies`, in one version (lockstep), each
internal dependency pinned to that exact version. A package ships `package.json`, its README,
`dist/LICENSE`, `dist/NOTICE`, and per source module a `.js` and a `.d.ts` file under `dist/src/`,
plus the JSON files its exports name. No TypeScript source, test or map ships. Only `temrax` has a
binary, named `temrax`.

The one optional dependency is the platform package `@temrax/keeper-win32-x64` of the supervisor
(record 0017, decision 13 and its amendment of 2026-12-06). npm installs it only on Windows x64
(`os`, `cpu`). It ships `keeper.py` and, under `runtime/`, the files of the pinned CPython
embeddable runtime, besides its licence files. Git never holds the runtime: the pack step takes it
from the pinned archive (`packages/supervisor/src/windows/runtime-pin.ts`), downloaded from
python.org and checked against the archive's pinned SHA-256, and every runtime file and `keeper.py`
are checked against their pins before packing and again in the packed tarball. A platform package
without pins is refused.

Every shipped manifest names the licence `Apache-2.0`, the repository with its package folder (npm
provenance requires the exact repository URL), the supported Node range and public access.

## Build (REQ-DIST-001)

`scripts/build-package.ts` builds one package with TypeScript 7 and, as reference, with 5.9.3.
When every declaration file of both compilers is byte-equal, the package ships the TypeScript 7
build; otherwise it ships the 5.9.3 build, and the build record lists the differing files. The
record of each package is part of `release.json` and of the dry-run output; for the platform
package the record names the runtime version and the archive digest instead.

## Tooling

`node scripts/release.ts <verb>`; each verb builds its own command lines and refuses any other
argument.

| Verb                                    | Effect                                                                                                                                                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pack --out <dir>`                      | checks the manifests, builds and packs the release set (fetching and checking the platform package's runtime), checks every tarball against the file list derived from the sources, writes `<dir>/release.json` |
| `digests --from <dir>`                  | checks every tarball against `release.json` and prints one line per tarball: its sha512 digest, file name, package and version                                                                                  |
| `publish --from <dir> --dry-run`        | checks every tarball against `release.json` and the registry, runs `npm publish --dry-run` and compares npm's file list with the checked one                                                                    |
| `suite --from <dir>`                    | runs the tests of every shipped package with their sources replaced by the files of the packed tarballs                                                                                                         |
| `check-tag <tag>`                       | refuses a tag that is not `v<x.y.z>`, a version the release set does not carry, `0.0.0`, a private package, or a version without a `CHANGELOG.md` section                                                       |
| `check-candidate <tag>`                 | refuses a tag that is not `v<x.y.z>-rc.<n>` (`n` from 1), and one whose final tag `v<x.y.z>` `check-tag` would refuse at the same commit                                                                        |
| `check-workflows`                       | checks `release.yml`, `release-candidate.yml` and `ci.yml` against the release rules below                                                                                                                      |
| `version <x.y.z>`                       | sets the release set to that version, pins internal ordinary, optional and development dependencies to it and removes `private`                                                                                 |
| `publish --from <dir>`                  | publishes the checked tarballs in dependency order; refuses private packages and npm older than 11.5.1; see "Registry check"                                                                                    |
| `publish --from <dir> --new-names-only` | publishes only the names the registry does not know at all; see "A release with new names"                                                                                                                      |

`node scripts/release-install.ts --from <dir>` is the Windows install proof: see below.

### Registry check

Before it publishes anything, `publish` asks the registry (`npm view <name>@<version>
dist.integrity`) for every package of `release.json`. A version npm does not hold is published; one
it holds with the tarball's digest was published before and is skipped; one it holds with another
digest stops the whole publication before any package is published. An answer the tool cannot read
stops it too: an unreadable registry never counts as an empty one. The dry run asks the same
question and prints the same decision, so a candidate shows it before the release.

### Windows install proof

`release-install.ts` installs the tarballs of `release.json`, after checking their digests, with
npm into a fresh folder, offline, against a registry that cannot answer and without lifecycle
scripts, so every package comes from its checked tarball; each installed package must hold exactly
the checked file list. The pack step refuses a shipped package with an install script, so a user's
install runs none either. It then runs the installed `temrax doctor` through npm's command shim
with a fresh helper store: the helper check provisions the keeper from the installed platform
package and supervises one job through it to a confirmed end, and the launcher check supervises a
process tree. Its twin installs the same tarballs without the platform package; the same check must
refuse with `helper-runtime-missing`. The hosted runner runs as an elevated administrator, so the
workflow step first makes the user the default owner of new folders, as on a host where the user is
no administrator. The proof is a smoke test of the installation, not the qualification of record
0017, decision 6 (see `CHANGELOG.md`, "Gaps").

## Workflows

- `ci.yml` has no release job; `check-workflows` still holds it to the rules: no OIDC token, no
  secret, no publish. It checks pull requests and merge groups. Scheduled and manual runs
  exercise the [full test matrix](merge-queue.md#events).
- `release-candidate.yml` is the candidate path. It runs on a pushed tag `v<x.y.z>-rc.<n>` and on a
  ready pull request that changes the release tooling (the workflows, `scripts/release*.ts`, the
  build scripts, `scripts/keeper-runtime.ts`, the platform package or the runtime pins). Job
  `build` checks, on a tag, that the commit is on `main` and that `check-candidate` accepts the tag;
  then the workflows and the types; it packs, records the tarball digests in the run summary and
  dry-runs. Job `suite` runs the packed suite on Node 24.12 and 26, and job `windows-install` the
  Windows install proof on both lines. No job requests an OIDC token, reads a secret or uses an
  environment; nothing is published. It is not a required check of `main`.
- `release.yml` runs only on a pushed final tag `v<x.y.z>`; a tag with a hyphen never starts it.
  Its jobs `build`, `suite` and `windows-install` are those of the candidate path (`suite` and
  `windows-install` line for line, which `check-workflows` holds), with `check-tag` in place of
  `check-candidate`. Job `publish` needs all three, verifies the manifest digest from `build` and
  publishes. Only `publish` requests `id-token: write`; it runs on `ubuntu-latest` (trusted
  publishing needs GitHub-hosted runners) in the environment `npm-release`, installs no package
  tools and reads no secret. Every action is pinned to a commit.

`check-workflows` (`scripts/release-workflows.ts`) reads the workflows line by line, so both
release workflows keep to a plain subset of YAML in which a line means what it shows: plain keys,
plain or single-quoted values, flow lists of plain words and `|` blocks; a quoted key, an escape, a
flow mapping, an anchor, an alias, a tag, a folded or continued value is refused. The commands that
prove and publish must be whole command lines, and a publication is named by exactly two: the dry
run, and the publication in job `publish`. Beyond these rules, the text of both release workflows is
pinned by its SHA-256 in the same file: a change to either workflow changes the checker with it.

Both workflows pack at the same commit with the same tools, so a candidate and its final tag on
that commit produce the same tarball digests; the digests in the two run summaries are compared
before anything is published.

## Release steps

1. The milestone is accepted, and the owner decides the version.
2. A tooling pull request runs `version <x.y.z>`, `pnpm install --lockfile-only`, and adds the
   `CHANGELOG.md` section with the four release items (guarantees, non-promises, qualified
   environments, gaps), taken over from "Unreleased". In the same pull request, update the
   [README](../../README.md) for every release. Match the maturity table to `delivery.stages`,
   the installation instructions to the published package set and Node requirements, and the
   support matrix to the release evidence and its gaps. The merge commit on `main` is the release
   commit.
3. The owner tags the release commit `v<x.y.z>-rc.<n>`. `release-candidate.yml` must be green: the
   packed suite on both Node lines, the Windows install proof, the digests in its summary.
4. On the owner's authorization, the tag `v<x.y.z>` goes on the same commit. `release.yml` builds,
   tests and proves again; its digests must equal the candidate's. Then its `publish` job waits for
   the environment's reviewer. Tags matching `v*` can be neither moved nor deleted.

## The first publication

npm's documentation, read on 2026-12-01: a trusted publisher can only be configured for a package
that already exists on the registry. The page
[npm trust](https://docs.npmjs.com/cli/v12/commands/npm-trust), section "Prerequisites", states
that the package must already exist; the page
[Trusted publishing](https://docs.npmjs.com/trusted-publishers) configures the publisher in the
package's settings and names no other way. So the first version of each new package cannot be
published through trusted publishing without a token. The order is:

1. **Protect the environment, before any tag.** The owner creates the environment `npm-release`
   with a required reviewer and a deployment rule for tags `v*`. A workflow run that uses an
   environment that does not exist creates it unprotected. **Done on 2026-12-07**, and checked
   through the GitHub API: the required reviewer is the owner's account, administrators
   cannot bypass the protection, and deployments are allowed only for tags matching `v*`. The
   trademark search that record 0010 requires before the first npm package is complete, and the
   owner cleared the name TEMRAX on the same day.
2. **Tag.** The release steps above: the candidate tag, then, on the owner's word, the final tag
   on the same commit.
3. **Publish by hand from the run's artifacts.** Only after the owner's word and a green
   `release.yml` run up to `publish`: the packed suite on both lines and the Windows install proof
   passed, and the digests equal the candidate's. The owner rejects the run's `publish` job,
   downloads the artifact `release` of that run, checks its `release.json` against the digests in
   the run summary, and runs `node scripts/release.ts publish --from <downloaded artifact>` signed
   in to npm with two-factor authentication. The first, hand-published version has no provenance.
4. **Set up trusted publishing per name.** For each published package: a trusted publisher with
   organization `temrax`, repository `temrax`, workflow `release.yml` and environment
   `npm-release`; then two-factor authentication required and tokens disallowed. From the next
   version on, `release.yml` publishes these names through trusted publishing, and npm adds
   provenance on its own.
5. **Handle a half-finished publication.** A publication that stopped part way (a network error,
   a refused name, a rejected two-factor prompt) leaves some packages at the new version and some
   not. Run `publish --from` again from the same artifact, by hand or by re-running the `publish`
   job of the same run: the registry check skips every version npm holds with the checked digest
   and publishes the rest in dependency order. Never re-pack for this; a tarball from another run
   is another artifact. A version npm holds with another digest stops the publication: npm never
   accepts a version twice, so that version is lost for the name, and the release goes on with the
   next patch version through the release steps. Do not unpublish a version others may have
   installed; deprecate it instead.

## A release with new names

A later release that adds a package name npm does not hold yet is half-finished by construction:
trusted publishing publishes the names before it in dependency order and fails at the new one.
`publish --from <dir> --new-names-only` avoids this. It asks the registry for each name of
`release.json` (`npm view <name> name`) and publishes only those for which npm answers E404; a name
the registry holds, with whatever versions, is left to the `publish` job, and an answer the tool
cannot read stops it, as in the registry check. With `--dry-run` it prints exactly the names it
would publish. The job `publish` needs no change: it skips every name the registry holds with the
checked digest, so the hand-published names are skipped and the others are published through
trusted publishing.

Two npm rules set the order. A trusted-publisher configuration that is newly created expires, and
can then neither be used nor edited, unless a publish validates it within 2 days. And a
configuration created after 2026-09-03 allows `npm publish` only if it was created with
`--allow-publish`. The order for a release that contains new names:

1. **Trusted publishers for every existing name that has none yet**, created at most 2 days before
   the final tag, with npm 11.15.0 or later (a new name cannot have one before step 3):

   ```text
   npm trust github <name> --file release.yml --repo temrax/temrax --env npm-release --allow-publish
   ```

2. **Final tag**, as in the release steps.
3. **Hand-publish the new names** from the artifact `release` of the run, once the run is green up
   to `publish` and its digests are checked. First the dry run, which names exactly the names it
   would publish, then the publication, signed in to npm with two-factor authentication. Nothing
   else is published by hand:

   ```text
   node scripts/release.ts publish --from <artifact> --new-names-only --dry-run
   node scripts/release.ts publish --from <artifact> --new-names-only
   ```

4. **Approve `publish`.** It publishes the other names through trusted publishing and skips the new
   ones.
5. **Trusted publishers for the new names**, created at most 2 days before the following release,
   with the command of step 1.
6. **After the first publish through trusted publishing**, set "Require two-factor authentication
   and disallow tokens" for each of these names.

A hand-published new name depends on packages that the `publish` job publishes afterwards; its
dependencies resolve once that job is done. When a name is published for the first time, npm also
creates a placeholder version `0.0.0-stage` ("Temporary package placeholder for staged
publishing"). It is harmless: the registry check asks for the exact version of the release.
