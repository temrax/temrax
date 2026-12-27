# Design note: the GitHub Actions CI adapter

Scope: REQ-VCS-008 (dispatch, results, artifacts and concurrency of a CI adapter, with runners,
shards and services as template variables) and the CI-artifact destination of REQ-VERIFY-018;
claim 8 at the GitHub API and artifact boundaries; records
[0012](../architecture/adr/0012-vcs-and-ci-adapters.md) decisions 2 and 3,
[0008](../architecture/adr/0008-persistence-and-state.md) decision 5 and
[0010](../architecture/adr/0010-distribution-and-packaging.md) decision 10 (public CI runs only the
synthetic suite; this package adds no CI job). Tested against a stub only: no live dispatch, no
token and no network in the suite. Written new.

**Packages.** `@temrax/schema/ci` reads the two records exactly (`ci-dispatch`, `ci-shard-result`,
version 1), since row M7.6a the two manifests of the queue run: `ci-verify-plan` (P's plan
artifact) and `ci-verify-run` (V's artifact), and since row M7.6b `ci-history-run` (G's history
artifact), version 1 ([queue gate](queue-gate.md), "Trust
boundaries of G and V"). `@temrax/core/ci` holds the provider-neutral `CiAdapter` seam the entry layer supplies.
`@temrax/ci-github-actions` (dependency table row 3) implements it, including its GitHub access:
record 0012 decision 2 gives dispatch, results, artifacts and concurrency to the CI adapter, and
adapters do not depend on each other, so the GitHub calls this needs live in the adapter's
`github` module; the VCS part of `vcs-github` (pull requests, checks, merge) is later work.

**GitHub access.** Only through the `gh` CLI with an argument vector the adapter builds, never a
shell: `gh api --hostname github.com --method <GET|POST> <endpoint>` (the GitHub Actions CI adapter
and server queue check stay on `github.com` in 1.1.0, refusing Enterprise hosts with
`enterprise_unsupported`), with a fixed allow-list of
five endpoints of the one bound repository (branch head, workflow dispatch, workflow runs of a head,
run artifacts, one artifact archive). Every value in an endpoint is checked first (repository
`owner/name`, workflow file name, branch name, 40-hex head, decimal IDs); a request body goes on
stdin. The child gets the caller's environment without `GH_HOST`, `GH_REPO` and `GH_DEBUG`; its
stderr is never read; a failed call refuses with a fixed code. Answers are read exactly: size
limit, JSON with duplicate keys, reserved keys and fixed secret shapes refused, each used field by
own property with type and allowed value, integers only from their exact digit token (never
rounded from a fraction or an exponent), IDs as decimal strings; anything else is a refusal.
Temrax never reads, stores or passes a token: `gh` authenticates itself.

**Dispatch.** `dispatch(head, obligations)`: the obligations (verify step IDs) are dealt in
sorted order onto at most `shards` shards. The bound branch's head must equal `head`, else
`ref_moved` and nothing starts. A fresh 128-bit nonce, the repository, workflow, branch, head and
shards form the `ci-dispatch` record; it travels as the workflow input `request` (with `nonce` and
the shard list as two more inputs), dispatched on the full reference `refs/heads/<branch>` so no
tag or other ref of the same name is meant, and the caller keeps it to collect later. A branch
name starting with `refs/` or equal to `HEAD` is refused.

**Binding.** A run belongs to a dispatch only when it is a `workflow_dispatch` run of the bound
workflow path in the bound repository, its branch is the bound branch, its head is the dispatched
head and its title is exactly
`temrax verify <nonce>`; none is `not_found`, two are refused. Its attempt must be 1 (a rerun is
refused). Each shard's artifact is named `temrax-<nonce>-<index>`, belongs to that run and head and
is not expired; another artifact with the nonce prefix is refused. Its manifest must name the same
nonce, repository, head, run ID and shard, and exactly the obligations dealt to that shard.

**Collection.** One observation per call: `not_found` and the waiting states are `pending`; the
caller's deadline turns a run that never ends into blocked obligations. A completed run is read
only when its conclusion is `success` or `failure`; any other conclusion blocks every obligation
(`run_cancelled`, `run_skipped`, …) and no artifact is read. A shard without its artifact blocks its
obligations (`artifact_missing`). The collection is green only for a `success` run whose every
obligation passed with evidence. Every artifact is checked before any evidence is written, so a
refusal stores nothing.

**Artifacts.** An archive is read in memory and never extracted: only `manifest.json` and
`evidence/<sha256>` regular files, stored or deflated, no encryption, no ZIP64, no duplicate name,
CRC-32 and sizes checked, size limits before and after inflation. A path elsewhere, a link or a
directory other than `evidence/` refuses the archive. Each evidence file must hash to its name,
be named by an obligation and hold no fixed secret shape; only then is it written to the caller's
store with `writeEvidence`.

**Destination.** In the CI job, `artifactEvidenceStore(folder)` is the evidence store with
destination `ci-artifact`: content-addressed files in `<folder>/evidence/`, written under a
temporary name and renamed, no update and no delete; `writeShardResult` adds the manifest. The
workflow uploads the folder as the shard's artifact; collection copies its evidence into the
caller's store, which re-hashes on reading.

**Template.** `renderWorkflow` writes the dispatched workflow from template variables: runner
label, maximum shards, Node version and service containers, each checked against a fixed form.
Inputs reach steps only through `env`, never inside a `run` text; actions are pinned by commit;
runs of one head share a concurrency group without cancelling the running one.

**The queue run's artifacts** (row M7.6a). `collectPlanArtifacts` and `collectVerifyArtifacts` list
the artifacts of the run itself through its own listing (never by a name or ID a job reported) and
keep those of P's prefix `temrax-plan-` and V's prefix `temrax-verify-`, each followed by the
attempt. An artifact the listing names for another run or head, or an expired one, is handed on as
`unreadable` without a download; a download or an archive the reader refuses is `unreadable` too.
The archive gives the manifest `manifest.json` and the record files `evidence/<sha256>`; any other
name makes it `unreadable`. The gate decides what an unreadable artifact means.

**The donor of the history** (row M7.6b). A sixth call lists the repository's runs by event
`merge_group` and group commit, and a run answer now also names its `workflow_url` when GitHub
sends one (a ruleset-required run's ends in `/actions/required_workflows/<id>`; absent, it names
none). `collectHistoryArtifacts` collects G's artifacts of the prefix `temrax-history-` by the
rules above. `ownWorkflowUrl(api, run)` reads this run's own workflow URL from its entry among the
`merge_group` runs at its own group commit. `chooseDonor(api, rule)` chooses the run whose history
this run takes: the one `merge_group` run at B of this repository that runs this run's own
ruleset-required workflow (the same workflow URL) on this run's required path,
completed green, whose `temrax-history-<attempt>` artifact of that attempt is listed for it and
readable, and whose manifest agrees with the run object and this run's source on every field
(repository, run ID and attempt, group commit B, its base B's first parent, the workflow ref, and the
workflow commit: under the branch pin the donor's own base, under a pin to a commit that commit).
Otherwise there is no donor (`own_run_unknown`, `no_run`, `ambiguous`, `not_succeeded`,
`artifact_missing`,
`artifact_unreadable`, `manifest_mismatch`).
