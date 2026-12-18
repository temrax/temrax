# Releasing

The owner authorizes the tags and approves publication on GitHub. A candidate
packs and tests the release without publishing.

## What ships

The release set is the CLI package `temrax` and `@temrax/router` with every workspace package they
depend on, through `dependencies` and `optionalDependencies`, in one version (lockstep), each
internal dependency pinned to that exact version. A package ships `package.json`, its README,
`dist/LICENSE`, `dist/NOTICE`, and per source module a `.js` and a `.d.ts` file under `dist/src/`,
plus the JSON files its exports name. No TypeScript source, test or map ships. Only `temrax` registers
a command on PATH. The supervisor carries its own Linux helpers.

The supervisor's optional Windows dependency is `@temrax/keeper-win32-x64`
(record 0017, decision 13 and its amendment of 2026-12-06). npm installs it only on Windows x64
(`os`, `cpu`). It ships `keeper.py` and, under `runtime/`, the files of the pinned CPython
embeddable runtime, besides its licence files. Git never holds the runtime: the pack step takes it
from the pinned archive (`packages/supervisor/src/windows/runtime-pin.ts`), downloaded from
python.org and checked against the archive's pinned SHA-256, and every runtime file and `keeper.py`
are checked against their pins before packing and again in the packed tarball. A platform package
without pins is refused.

The supervisor selects `@temrax/keeper-darwin-arm64` or `@temrax/keeper-darwin-x64` on
macOS. For each platform package the macOS packer checks `os`, `cpu` and the target-specific SHA-256 of
`dist/keeper` before and after packing. It builds the signed file from source with the pinned
keeper toolchain. The Windows install proof excludes packages for other operating systems.

Every shipped manifest names the licence `Apache-2.0`, the repository with its package folder (npm
provenance requires the exact repository URL), the supported Node range and public access.

## Build (REQ-DIST-001)

`scripts/build-package.ts` builds one package with TypeScript 7 and, as reference, with 5.9.3.
When every declaration file of both compilers is byte-equal, the package ships the TypeScript 7
build; otherwise it ships the 5.9.3 build, and the build record lists the differing files. The
record of each package is part of `release.json` and of the dry-run output. The Windows record
names the runtime version and archive digest. Each macOS record names the CPU and keeper digest.

[The Linux build](../../scripts/linux-keeper.ts) uses Zig 0.15.2 to cross-compile the same
C source for x64 and arm64 with static musl, without build IDs or clock macros. It checks the
[compiler archive](https://ziglang.org/download/index.json) against the pinned SHA-256 before
extraction. On a cache miss the build tries two [community mirrors](https://ziglang.org/download/community-mirrors/)
and then the original download, once each with a 90-second limit. Only matching bytes enter
the cache. A verified archive can be reused from the temporary directory's `temrax-build`
folder. The toolchain and musl notices ship in `dist/NOTICE`. Both the build and the extracted
supervisor tarball must match [the executable pins](../../packages/supervisor/src/posix/linux-pins.ts).
After a source or compiler change, reproduce both outputs independently before updating those pins.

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
  ready pull request that changes the release tooling listed in its
  [path filter](../../.github/workflows/release-candidate.yml). On a pull request only, the
  disposable build checkout uses `<run ID>.0.0` for the packages and their workspace pins.
  npm checks even a dry run against `latest`, so the run ID goes first. The same npm
  integrity check and dry run apply. These test builds cannot supply a tag's release evidence.
  Job `build` checks, on a tag, that the commit is on `main` and that `check-candidate` accepts the tag;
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

1. After milestone acceptance, propose a version. In one tooling PR run
   `node scripts/release.ts version <x.y.z>` and `pnpm install --lockfile-only`. Move the guarantees,
   non-promises, qualified environments and gaps from Unreleased to the new changelog section.
   Update the [README](../../README.md) for the actual stages, packages, Node range and support
   evidence. Check the merge, any repairs and the main audit. A version correction needs a PR.
2. Work from the clean release commit on main history. Use the last release or repair PR number,
   its full merge SHA and the exact candidate tag. The companion reads GitHub and npm. It never
   pushes a tag, publishes a package or approves a deployment.

   ```sh
   node scripts/release-check.ts inspect <pr> <sha> <vX.Y.Z-rc.N>
   node scripts/release-check.ts inspect <pr> <sha> <vX.Y.Z-rc.N> <candidate-run-id>
   node scripts/release-check.ts compare <pr> <sha> <vX.Y.Z-rc.N> <candidate-run-id> <final-run-id>
   node scripts/release-check.ts verify <pr> <sha> <vX.Y.Z-rc.N> <candidate-run-id> <final-run-id>
   ```

3. **Owner decision 1.** After `INSPECTED`, present the version, notes, full SHA, both exact tags,
   package changes and any setup work. Ask once for the candidate and, conditional on its success,
   the final tag on that same SHA. Recheck before each push. With explicit consent, push only the
   candidate. Repeat `inspect` with its run ID. Only `CANDIDATE_PASSED` permits the final push.
   Watch each tag push directly. A PR run cannot substitute for either proof.
4. **Owner decision 2.** Run `compare` while `publish` waits. Both runs need a green original build,
   packed suites and Windows proofs on both Node lines. See [recovery](#recovery) for a setup interruption.
   The manifest and every tarball digest must
   match. Show the runs, SHA, digest results and present and pending counts. On `MATCHED`, link the
   exact waiting run. On `SETUP_REQUIRED`, include the setup below and withhold approval until
   resolved. On `ONBOARDING_REQUIRED`, keep the job waiting and follow the new-name procedure.
   Only the owner approves `npm-release` on GitHub. The shared account permits approval
   technically. The agent must never approve or bypass it. GitHub cannot enforce the comparison.
5. Observe through completion without a chat reply. Run `verify` on Windows x64. Report the runs,
   times, digests, exact versions, latest tags, pins, downloaded bytes, provenance references and
   clean install with scripts disabled. Only `VERIFIED` closes the release. Report signature
   verification and private account settings as unchecked.

## Publisher setup

Keep the 23 connections validated at 0.9.0 when their inputs are unchanged. For the release
after 0.10.0, give the owner both macOS package links together on `SETUP_REQUIRED` while the
final job waits.

In each package's [trusted publisher settings](https://docs.npmjs.com/trusted-publishers/) the owner
connects GitHub Actions, `temrax/temrax`, `release.yml`, `npm-release` and direct publishing.
Staging alone is insufficient. Withhold approval on any doubt or if the first trusted publication
cannot succeed within two days of the earliest new connection. Never substitute a token. After
first use, require two-factor authentication and disallow tokens for each name.

## A release with new names

Apply this procedure to `@temrax/keeper-darwin-arm64` and `@temrax/keeper-darwin-x64` on their
first publication at 0.10.0. Both inspections must list exactly these two in `newNames`.
They have no install scripts. Each ships only one architecture.

A [new npm name](https://docs.npmjs.com/cli/v12/commands/npm-trust) requires separate onboarding.
A changed set stops the routine path. Obtain separate approval and prove the final artifact
against the candidate before any first publication. With the protected job waiting, the owner
checks that the dry run lists exactly the remaining `newNames` from `ONBOARDING_REQUIRED`
and publishes only those from the checked final artifact with two-factor authentication.

```sh
node scripts/release.ts publish --from <artifact> --new-names-only --dry-run
node scripts/release.ts publish --from <artifact> --new-names-only
```

Repeat `compare` before approval. A partial publication leaves the remaining name in `newNames`.
Require `MATCHED` with two present and 23 pending. The job skips both matching versions.
Report `manualWithoutProvenance` from `verify` alongside the 23 provenance references. Both
manual packages need the same digest, download, pin and installation checks as the other packages.

## Recovery

- Stop on rejection, lost consent, a changed SHA or tag, a failed candidate or ambiguous evidence.
  Read remote refs and runs after a lost response. Never repeat an uncertain push, move or delete a
  release tag. Get fresh consent for outstanding writes after a restart. After both pushes, resume
  observation only for a unique proven pair. Treat early approval as an incident.
- A failed product proof stops the release. One proof in the pair may have one
  owner-authorized second attempt if GitHub shows that the first attempt stopped during
  runner setup. Only checkout and tool setup may have run, including a successful Git
  revision check during suite setup. All subsequent steps through the product check must
  be explicitly skipped. A failed revision check never qualifies.
- Inspect the first attempt and confirm four green proofs, the original upload ID and
  digest, and a skipped publication on a final run. Repeat only the interrupted job.
  The checker reads both attempts from GitHub. The other executions, including the build,
  must be unchanged. A new archive, missing evidence, another failure or any further attempt
  stops the release. Keep the deployment waiting until the ordinary comparison passes.
- A mismatched final proof blocks the recommendation. A source fix needs a new version.
  On partial publication reconcile every name. Retry only transient reads with backoff. Report
  unresolved names 30 minutes after job completion. Recovery needs separate authorization and the
  same checked final artifact. Never repack, overwrite a conflict or unpublish.
