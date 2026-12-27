For contributors and integrators reading `@temrax/ci-github-actions` internals. Most users install [`temrax`](../../packages/cli/README.md).

# @temrax/ci-github-actions

The CI adapter for GitHub Actions (REQ-VCS-008): it dispatches verify obligations to a bound
workflow, finds the run by its nonce and collects each shard's result and evidence; and the
CI-artifact destination of the evidence store (REQ-VERIFY-018). It implements `CiAdapter` of
`@temrax/core/ci`; dependency table row 3 (`schema` and `core` only). The rules are in the
[design note](../design/ci-github-actions.md). The suite runs against an in-memory stand-in
for GitHub: no live dispatch, no token, no network.

## Use

```ts
const api = actionsApi('owner/name', ghCommand());
const ci = githubActionsCi(
  { repository: 'owner/name', workflow: 'temrax-verify.yml', ref: 'main', shards: 4 },
  api,
);
const record = await ci.dispatch(head, stepIds); // keep the record
const collection = await ci.collect(record, evidenceStore); // once per observation
```

- `actionsApi(repository, runner, host?)`: the six GitHub calls of the adapter on one repository (branch
  head, workflow dispatch, workflow runs of a head, queue runs of a head, run artifacts, artifact
  archive), each sent as `gh api --hostname <host> --method <GET|POST> <endpoint>` (default
  `github.com`) with checked values only, request
  bodies on stdin; no argument may hold a value in the form of a secret. Answers are read exactly;
  a failed call refuses `call_failed`, an answer outside its form `invalid_response`, a list longer
  than one page (100) `too_many_entries`. The package also exports merge-queue and timeline helpers
  (`readPullTimeline`, `readPullRunTimes`, `collectHistoryArtifacts`, `collectPlanArtifacts`,
  `collectVerifyArtifacts`, `previousGroupOutput`, `ownWorkflowUrl`, `historyArtifactName`).
- `ghCommand({ program?, prefix?, timeout?, clock? })`: starts `gh` directly (no shell) with the caller's
  environment minus `GH_HOST`, `GH_REPO`, `GH_DEBUG` and `DEBUG`, and `GH_PROMPT_DISABLED=1`; its
  stderr is never read; a stop, a timeout (default 120 s) or more output than the call's limit is
  no answer; the call settles at its limit even while a grandchild still holds its output open, and an answer that ends at or after the limit is no answer, however complete. `gh` authenticates itself; this package never reads, stores or passes a token.
- `githubActionsCi(binding, api, { nonce? })`: `binding` is `repository`, `workflow`, `ref` (the
  branch) and `shards` (1 to 32) from trusted configuration, in the fixed forms of the
  `ci-dispatch` record. `dispatch(head, obligations)` deals the sorted step IDs onto at most
  `shards` shards (`dealShards`), refuses `ref_moved` unless the branch points at `head`, and sends
  the record on `refs/heads/<branch>` as the workflow input `request` with `nonce` and `shards` (the shard indexes as a JSON
  list). `collect(record, store)` refuses a record of another binding (`unbound_dispatch`) and
  returns `pending` or `completed` as `CiCollection` describes; see the design note for the binding
  of run, artifacts and shard results and for the refusal codes.
- `readArchive(bytes, limits?)`: an artifact archive in memory, never extracted: only
  `manifest.json` and `evidence/<sha256>` (and a folder entry `evidence/`), regular files from MS-DOS
  or Unix hosts, stored or deflated, no encryption, no ZIP64, every byte accounted for, CRC-32 and
  sizes checked, at most 64 MiB per entry and 256 MiB in all; anything else is `archive_invalid`.
- `artifactEvidenceStore(folder)` and `writeShardResult(folder, text)`: the evidence store with
  destination `ci-artifact` for the shard job, writing `<folder>/evidence/<sha256>` and, once,
  `<folder>/manifest.json` (a `ci-shard-result` record whose evidence is already in the folder).
- `renderWorkflow({ runner, shards, node, services? })`: the dispatched workflow from template
  variables, each in a fixed form. The run title is `temrax verify <nonce>`, the shard matrix comes
  from the `shards` input, each job uploads `temrax-ci-artifact` as `temrax-<nonce>-<index>`, inputs
  reach steps only through `env`, actions are pinned by commit, and runs of one head share a
  concurrency group without cancelling the running one. The job runs
  `npx --no-install temrax verify --ci-shard --ci-out temrax-ci-artifact` with the request in
  `TEMRAX_CI_REQUEST` and the shard index in `TEMRAX_CI_SHARD`; that command is the verify CLI's.
