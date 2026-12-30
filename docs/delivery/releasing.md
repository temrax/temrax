For maintainers of Temrax. You do not need this page to use it.

# Releasing

A commissioned patch or next minor with unchanged names has one owner stop at the protected
GitHub deployment. Other releases also need explicit tag approval.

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
without pins is refused. The package keeps 33 files (17,052,637 bytes) unchanged from the official CPython 3.15.3
archive, including the publisher-signed binaries, `LICENSE.txt` and `python.cat`.
Packing leaves out the OpenSSL and SQLite files `_hashlib.pyd`, `_ssl.pyd`,
`libcrypto-3.dll`, `libssl-3.dll`, `_sqlite3.pyd` and `sqlite3.dll`.
If a checkout still has the 39-file package runtime, move that generated folder aside before
installing again. Leave the helper store of running jobs alone. After a rollback to the
39-file release, use a fresh job directory if the previous job used the 33-file release.
The older release cannot verify the newer helper.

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

| Verb                                    | Effect                                                                                                                                                                                                           |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pack --out <dir>`                      | checks the manifests, builds and packs the release set (fetching and checking the platform package's runtime), checks every tarball against the file list derived from the sources, writes `<dir>/release.json`  |
| `digests --from <dir>`                  | checks every tarball against `release.json` and prints one line per tarball: its sha512 digest, file name, package and version                                                                                   |
| `publish --from <dir> --dry-run`        | checks every tarball against `release.json` and the registry, runs `npm publish --dry-run` and compares npm's file list with the checked one                                                                     |
| `suite --from <dir> --part <k>/<n>`     | runs part k of n of the tests of every shipped package with their sources replaced by the files of the packed tarballs; the n parts together run every test file once, and the command is refused without a part |
| `check-tag <tag>`                       | refuses a tag that is not `v<x.y.z>`, a version the release set does not carry, `0.0.0`, a private package, or a version without a `CHANGELOG.md` section                                                        |
| `check-candidate <tag>`                 | refuses a tag that is not `v<x.y.z>-rc.<n>` (`n` from 1), and one whose final tag `v<x.y.z>` `check-tag` would refuse at the same commit                                                                         |
| `check-workflows`                       | checks `release.yml`, `release-candidate.yml` and `ci.yml` against the release rules below                                                                                                                       |
| `version <x.y.z>`                       | sets the release set to that version, pins internal ordinary, optional and development dependencies to it and removes `private`                                                                                  |
| `publish --from <dir>`                  | publishes the checked tarballs in dependency order; refuses private packages and npm older than 11.5.1; see "Registry check"                                                                                     |
| `publish --from <dir> --new-names-only` | publishes only the names the registry does not know at all; see "A release with new names"                                                                                                                       |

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

The owner commissions a release. Prepare one tooling PR from the last product merge.
Use `node scripts/release.ts version X.Y.Z` and `pnpm install --lockfile-only`.
Preserve prior notes. In a single short patch section describe what changed, the kind of
guarantee, limits, qualified environments and gaps. Update README version references
mechanically. Land any new product guidance with the product change.

For this repository in single-user mode the gate reads Git objects against the protected
base. Only the exact patch rewrite of the existing manifests and internal pins, matching
lockfile specifiers, new notes and optional README version substitutions qualifies.
The PR needs no QA plan or review for that diff. Any ambiguity, extra file, mode change
or unrelated edit keeps normal checks. The same selection applies to the merge group.
A minor version PR always keeps the normal checks, including its QA plan and review.
Do no local work that repeats CI.

- Admission binds the current head and the active queue rules. The candidate workflow
  skips its disposable build for a proven version PR. Other selected tooling PRs keep it.
- The merge group checks the workflow contract and scans new text for secrets.
  Required server verification installs from the frozen lock and runs the release
  consistency test. The main audit checks the landed revision.
- The final tag builds once. Each consumer checks the manifest digest from that build.
  The packed suites and Windows installs run on Node 24.12 and 26. The suite of each line runs in
  four parts at the same time; each part deals the test files of its checkout the same way, so the
  parts together run every file once, and the workflow rules hold the four parts. Only after all pass
  can `publish` request the protected `npm-release` deployment. It checks the exact
  tarballs against that manifest. Only this job gets `id-token: write`.
- After publication, `registry` on Windows x64 waits up to twenty minutes for npm.
  It checks all published versions, latest tags, integrity values, downloadable
  provenance and tarball availability, then installs from npm into a fresh project
  with scripts disabled. The lock must include every target. Only compatible packages
  may be installed. This job has read access, no secrets and no publishing token.

`check-workflows` checks triggers, jobs, permissions, actions and dependencies, and
pins the full release workflow texts. Review the exact change before updating the
corresponding digest in `scripts/release-workflows.ts`.

## Release steps

Use a clean checkout of the exact merge SHA. In the commands below, PR is the version
PR number, SHA its full merge commit, C the candidate run ID and F the final run ID.
Keep protected tags immutable. Only the owner approves the deployment on GitHub.
The agent shares the account and must never approve or bypass the protection.

### Patch or next minor

For a later patch on the published line or the next minor (1.0.x to 1.1.0), with the same
names and publishers, the owner's release order authorizes one final tag on that exact
merge. Check the order is still current. A patch PR must be the pure version change. For a
minor the checker reads the manifests, notes and workflow texts at SHA instead.

```sh
node scripts/release-check.ts inspect PR SHA vX.Y.Z
```

Only `INSPECTED` with green main audit permits the agent to tag SHA and push that
one tag. Stop and ask the owner on any mismatch, missing audit or uncertainty.
Watch the run directly. When the proofs pass, run

```sh
node scripts/release-check.ts waiting PR SHA vX.Y.Z F
```

On `WAITING`, give the owner the exact run link and SHA for the single deployment
approval. Watch through completion, then read the registry job result with

```sh
node scripts/release-check.ts verify PR SHA vX.Y.Z F
```

Report `VERIFIED` only for the successful, approved run. Record time from last product
merge through publication and owner stops in the PR. Private account settings and
cryptographic provenance signatures remain unchecked.

### Major, skipped minor or new names

Use the candidate path. Inspect before asking the owner to approve both exact tags on
SHA. Only a successful candidate and original artifact authorize the final tag on the
same revision.

```sh
node scripts/release-check.ts inspect PR SHA vX.Y.Z-rc.N
node scripts/release-check.ts inspect PR SHA vX.Y.Z-rc.N C
node scripts/release-check.ts compare PR SHA vX.Y.Z-rc.N C F
node scripts/release-check.ts verify PR SHA vX.Y.Z-rc.N C F
```

Push the candidate after approval and the final tag only on `CANDIDATE_PASSED`.
At the waiting deployment compare both manifests and every tarball digest. Resolve
`SETUP_REQUIRED` or `ONBOARDING_REQUIRED` before asking for the owner's GitHub approval.
GitHub cannot enforce this comparison. Only `MATCHED` permits approval. After publication
the registry job supplies the completion evidence.

## Publisher setup

Keep the 25 existing connections. The owner configures each [trusted publisher](https://docs.npmjs.com/trusted-publishers/)
for `temrax/temrax`, `release.yml`, `npm-release` and direct publishing. Never substitute
a token. First use must succeed within two days. Require two-factor authentication
and disallow tokens after first use.

## A release with new names

A changed set requires separate approval, an explicit onboarding change to the checker
and a proven candidate. Identify every new name and any first publication without
provenance. Keep the protected deployment waiting. Only the owner may use two-factor
sign-in to publish the approved new names from the matched final artifact.

```sh
node scripts/release.ts publish --from <artifact> --new-names-only --dry-run
node scripts/release.ts publish --from <artifact> --new-names-only
```

The dry run must list exactly the missing names. Repeat the comparison after onboarding.
Withhold approval until every existing version has the exact expected digest.

## Recovery

A failed proof on the short path spends the version. Do not repeat a job, move a tag or
publish by hand. Correct the problem and use the next patch, 1.1.1 after a failed 1.1.0,
only after confirming publication was skipped. If publication started, stop and report
the registry state. A failed registry job leaves the release unverified and never
authorizes a second publication.

On the candidate path only, a single interrupted setup job across both runs may be
repeated once. Require GitHub step evidence that all product work was skipped, all
other proofs passed and the original build and artifact stayed unchanged. Any other
failure stops the cut. Recheck consent, refs, protections and run identities after
any interruption.
