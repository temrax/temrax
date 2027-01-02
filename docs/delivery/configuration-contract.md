# Configuration contract

Use the [1.0 compatibility list](compatibility.md#project-configuration) to find
a field or check the options of the command that consumes it. The
[loader](../../packages/core/CONFIGURATION.md) reads the exact integer
`schemaVersion` and selects its frozen schema from `@temrax/schema`.
Changing the meaning or accepted shape requires a new schema version.
Keep older readers and fixtures.

## Context ownership

<!-- prettier-ignore -->
| First version | Configuration available from this version |
| --- | --- |
| 1 | `router`, `models`, `credentials`, `security` and `delivery.stages` |
| 2 | `observation`, with the prefix `TEMRAX_OBS_` reserved for observation variables |
| 3 | `execution` slots and named resources |
| 4 | `evidence` policies, storage, Git refs and stack checks |
| 5 | [Operating mode, review and merge governance](../design/config-v5-contract-head-v2.md) |
| 6 | [Data released to each provider](../design/config-v6-provider-data.md) |
| 7 | [Worker turns and measurement lines](../design/config-v7-work.md) |
| 8 | [QA plans for protected paths](../design/review-command.md#planning-qa) |
| 9 | [API budget policy](../../packages/router/README.md#limits-and-budgets) |
| 10 | [Test commands of the project](../design/test-commands.md), [agents that work in a client](../../packages/cli/README.md#all-agents-of-a-project), [reviewers for each author](../../packages/cli/README.md#temrax-agents-review), and `review.rounds` up to 50 |
| 11 | [Reserve the merge for the owner](#reserve-the-merge-for-the-owner) in a single-user project |
| 12 | [Share the results of landed changes](#share-the-results-of-landed-changes) in a single-user project |

The router works on its own. Every object is closed. Refuse unknown sections,
keys and versions, duplicate keys at any depth, `__proto__` and `constructor`
before merging any layers.

## Project commands and GitHub checks

From version 10, put [project commands](../design/test-commands.md#configuration) in
`evidence.stack.commands`. For a required check such as a linter that returns an exit code
without test cases, set `"format": "exit-code"` and `"reports": "stdout"` on that command.
A zero exit counts as one passing check. For a test suite, use its report format so Temrax
can check the individual results.

For a [required GitHub workflow check](team.md), use `github.com` and keep
`operation.mode` set to `"single-user"`. Set `teamCheck` at the top level in version 10 or later.
With `"workflow-pr"`, the workflow tests the proposed merge on the pull request.
With `"workflow-queue"`, a green pull request check only admits the change to the queue.
Both settings test merge groups. Combining `teamCheck` with `githubHost` or team mode
stops configuration loading.

## Reserve the merge for the owner

To check changes and decide yourself when to merge, run `temrax agents set --merge owner`
(which upgrades `schemaVersion` to `11` and sets `operation.merge`), or edit `temrax.config.json`
on the target branch so `schemaVersion` is `11` and the operation entry reads
`"operation": { "mode": "single-user", "merge": "owner" }`. Run `temrax agents set --merge default`
to return to direct delivery.

The target branch decides. A setting added in a pull request takes effect only after
it lands. Versions 1 through 10 and team mode reject `operation.merge`. From version 11,
omit the field or set it to `"default"` to use the usual delivery path.

Before switching, update the copies of Temrax that read this configuration, including
those in CI. Temrax 1.5.0 stops with `unsupported_version` when it reads version 11, even if
`operation.merge` is absent. To go back to 1.5.0, first restore a compatible configuration
on the target branch. Removing the owner setting also restores the usual merge behavior.

After the required checks and reviews pass, Temrax leaves the target unchanged, even
when you run delivery again. The JSON result shows `outcome: "verified"` and `next.merge: null`.
Temrax offers no merge command. On GitHub, open the pull request link and decide whether
to merge there. Temrax leaves the queue untouched. On other Git servers, compare the
target, base and checked commit with the values on your server before merging there.
If either branch moved, run `temrax deliver` again.

A handover counts as zero deliveries. After you merge on GitHub, a matching squash,
merge commit or rebase can count once. Temrax needs evidence tying the landing to
the checked change and base. A different base cannot inherit the earlier result.

## Share the results of landed changes

The proof of a delivery stays on the computer that delivered it. To let colleagues see what
was checked, set `schemaVersion` to `12` and `"observation": { "shareResults": true }` in
`temrax.config.json` on the target branch. It is off by default. Team mode and earlier
versions reject it.

Everybody who can read the repository can then read the results. Each landed change adds one
small record to `refs/temrax/shared` on the project's own Git server:

- the landed commit, its base, the tested commit and its files as Git names them
- the digest of the verification, and whether a required review read the request
- how many criteria were proven by a test, a command or a line in a file, and how many are
  open, dropped, changed or unreadable
- the version of Temrax

Names of criteria, expected values, texts, logs, paths, accounts and costs stay on your
computer. A change counts from the first landing whose base has the switch. Earlier ones are
never sent.

On a Git server other than GitHub `temrax deliver` shares the result after its push. On GitHub
the [background collection](needs.md#cost-figures-what-is-opened-processed-and-kept) does. If you turned it off, or you merge yourself or
through a queue, run `temrax observe --fetch` once the change has landed. The same command
repeats a result that could not be shared. It never asks for a sign-in, and a landed change
stays landed.

A colleague runs `temrax observe --fetch`. It names the newest change on the target branch and
says what the delivering computer reported, `Verified` or checks passed with the proof open, or that
there is no shared result. Under `shared.changes` the answer lists the results of the newest 50
changes by commit. A result counts only for the commit it names, with the same files and on a
base that the branch held before.

A shared result is a report. Everybody who may push can write or remove one. It saves no test
and no review, counts in no figure, and starts no merge. No shared result says nothing about
whether a change was checked. If a damaged record keeps results from being read, delete the ref
with `git push origin --delete refs/temrax/shared`. The next `temrax observe --fetch` on each
computer shares its newest results again. Temrax refuses the switch when another setting uses
this ref, and leaves a ref of this name alone that holds something else.

Update every copy of Temrax that reads this configuration first. Versions before 2.0.0 stop
with `unsupported_version`.

## Layers and trust

The loader applies package defaults (1), protected project configuration (3), then per-run overrides (5). Objects merge recursively; arrays replace completely, scalars replace, omission inherits, and null never deletes. Each supplied document carries `schemaVersion` and is checked before merging, so an invalid lower layer cannot be hidden by an override. Validate the merged result again, including profile and credential references. Procedure-package and project-overlay layers (2 and 4) are unsupported.

The loader requires an explicit source: a trusted installation directory or a repository plus full immutable base commit. It reads only `temrax.config.json`; the Git source reads the blob at that commit, never the working tree. There is no candidate source or implicit cwd search. The trusted launcher is responsible for selecting the installation/base; a caller-supplied label alone is not proof of trust. Run overrides may change only router route, assignments, budget and timeout. They cannot change security, credentials, model definitions, effect levels or stages. Defaults grant no credential, model or read permission. Filesystem and Git reads have explicit injectable seams.

From version 10, top-level `githubHost` pins a single-user repository's confirmed GitHub Enterprise
host (`*.ghe.com` or GHES 3.21+) from the default branch only.

## Secrets and stages

`credentials.names` contains provider/name records whose names match `TEMRAX_[A-Z][A-Z0-9_]*`. Each vendor needs its own name. A vendor cannot take another vendor's default name, even when the other vendor has a custom name. Key management and model lookup refuse either conflict with `key_name_shared` before using a key. Values and credential storage are absent. Named models reference these names, never their contents. Every layer is scanned for fixed recognizable token/private-key/credential-URL shapes; effective `security.secretPatterns` additionally scan all layers. Patterns must compile, and refusals contain codes and layer identifiers, never input values. Pattern matching does not claim to detect arbitrary secrets. The router enforces the data release.

A control's `effectLevel` is `observing` or `required`; the router defaults to `observing`. It only tells consuming components whether the recorded control outcome is binding. It never weakens data release, credential checks, configuration validation or fail-closed refusal; these apply equally at both levels. Optional `delivery.stages` records component, stage (`built`, `accepted`, `observing`, `required`, `suspended`), date, evidence reference and decision reference. These are records, not commands to change a stage or pin. This package changes neither the project's stage nor its pin.

## Threat model and evidence

In scope: using invalid or unknown-version configuration; secret-shaped content in configuration; surprising layer precedence; silently ignored sections or keys; candidate configuration entering protective decisions. Out of scope: resisting a local user who deliberately edits trusted configuration, and credential storage. Claim 8 case pairs cover acceptance/refusal, exact numeric tokens, unknown fields, secret-shaped values and retained v1 examples. A precedence table and an independently specified counter-test cover merge and trust boundaries.
