# Compatibility from Temrax 1.0

Use this list before pinning a script or saving a record for another release.
[Distribution decision 19](../architecture/adr/0010-distribution-and-packaging.md)
covers the CLI, project configuration, published schemas, adapter contracts and
`@temrax/router`. The list describes the interface of 1.x. The installed package version
determines which features are available.

- **Stable** entries keep their meaning across 1.x. Removing one or changing its
  meaning requires a major release.
- **Experimental** entries can change between minor releases. Pin the exact package
  version when relying on them.

Records have their own integer versions. A newer writer does not change the
meaning of an older record. Reject an unknown version on a protective path and
report a gap when reading it for measurement.

If Temrax is installed both in the project and globally, compare `temrax --version` and
`npx --offline temrax --version` in the same terminal before saving settings. The commands
can pick different versions. `temrax doctor` does not warn about a mismatch. Version 1.5.0
refuses configuration version 11.

After a return to 1.5.0, `temrax observe` can count more deliveries as Verified under the
older rule, but the records stay intact and 1.6.0 shows the original classifications again.

## Commands and options

The **stable** single-user path is `temrax init` on the trusted default branch and
`temrax deliver` in the ready pull request's checkout. Both work without flags.
The agent obtains the base and head from the same GitHub project, runs verification
and supplies the evidence to the gate. Missing or conflicting evidence stops delivery.
No arguments, `help` and `--help` print usage.

### Expert commands

The following commands and flags are **experimental**. The [assisted trials](client-runs.md)
exercised specific review, verification and gate invocations. They did not qualify the
full set of combinations. Read each row after `temrax`. Use the
[CLI manual](../../packages/cli/README.md) for values, defaults, required inputs
and combinations. The groups below save repetition. For example, `doctor`
accepts the Clients flags. Only `route` and `review run` also accept `--agy`.
A supplied executable is never evidence of a passed probe.

<!-- prettier-ignore -->
| Group | Flags |
| --- | --- |
| Clients | `--git --claude --codex --codex-home --launcher --wsl-executable --wsl-distribution --wsl-node --wsl-bridge --wsl-slot --wsl-codex-home` |
| Pull | `--repository --repository-name --pull-request --vcs --gh --ci` |
| App | `--github-app-id --github-app-key` |
| Checkout | `--repository --base --contract --git --node --python --playwright` |
| Approval | `--vcs --gh --ci --approver-profile --evidence --exclude` |
| Workflow | `--workflow-ref --workflow-sha --pin-tag --pin-commit` |
| Journal | `--vcs --git --repository --root --config-dir --stream --gh` |

<!-- prettier-ignore -->
| Command | Groups and additional flags |
| --- | --- |
| `init` | `--repository --json --github-host --test-command --test-reports --test-folder --test-format --test-environment --team --queue --owner` |
| `qa` | None |
| `agents` | `--all --json --repository --git` |
| `agents apply` | `--setup --writers --reviewers --qa --image --scope --pay --expect --repository --git` |
| `agents review` | `--written-by --by --second --unchecked --expect --repository --git` |
| `agents set` | `--standard --agent --client --models --remove --pay --budget --at-budget --timeout --share --image --merge --collect-after-delivery --unchecked --expect --repository --git` |
| `agents models` | `--refresh --repository` |
| `keys` | `--json --repository` |
| `keys set` | `<anthropic\|google\|openai> --no-check --repository` |
| `keys remove` | `<anthropic\|google\|openai> --repository` |
| `doctor` | Clients + Pull + `--claude-model --claude-effort --codex-model --codex-effort --probe-profiles --claude-billing --config-dir --verify-repository --verify-base` |
| `host mark-personal` | `--subscription` |
| `host unmark` | None |
| `team checkout` | None |
| `team check` | None |
| `route` | Clients + `--agy --repository --base --candidate --operation --role --prompt-file --result --answer --probe-record --config-dir --route --read-confinement --caller-provider` |
| `route --operation work` | `--repository --base --worktree --role --delivery --conversation --git --codex --codex-home --agy --launcher --prompt-file --result --answer` |
| `route status` | `--job` |
| `route reap` | `--job --worktree --git` |
| `review status` | Pull + App + `--git --role --operation --profile --authors --author --contract` |
| `review run` | Clients + Pull + App + `--agy --role --operation --profile --authors --author --contract --request-file --prompt-file --result --answer --probe-record --first-role --locale --route --read-confinement --caller-provider` |
| `review authorize` | Pull + `--git --role --operation --profile --authors --author --contract --request-file` |
| `gate` | Pull + `--contract --git --green --checkout --authors` |
| `gate accept` | Pull + App + `--contract --git --surface` |
| `gate records` | `--repository --repository-name --pull-request --base --head --contract --git` |
| `gate --preliminary` | Pull + App + `--contract --git --authors` |
| `gate queue-plan` | Workflow + `--parts --repository --remote --repository-name --pull-request --base --head --group --contract --run-id --attempt --out --git --node --gh` |
| `gate queue-run` | Workflow + `--remote --repository-name --base --group --run --attempt --enforcing --out --gh --git --plan-digest --part-digest --history-out` |
| `slot run` | `--config-dir --docker --cwd --lanes --exclusive --label --resource --root --delivery` |
| `slot status` | `--config-dir --state-dir` |
| `slot cancel` | `--config-dir --state-dir --acquisition` |
| `slot reap` | `--config-dir --state-dir --docker` |
| `slot release` | `--config-dir --state-dir --docker --operator --reason` |
| `verify check` | `--repository --command --git --node --python --playwright` |
| `verify plan` | Checkout + `--enforcing` |
| `verify approve` | Checkout + Approval + `--enforcing` |
| `verify confirm` | Checkout + Approval + `--head --enforcing` |
| `verify confirmation` | `--repository --base --head --contract --git` |
| `verify run` | Checkout + `--known-failing --approval --enforcing` |
| `verify aggregate-ci` | `--repository --approval --contract --enforcing --python --playwright` |
| `verify queue-run` | `--repository --plan --part --parts --plan-digest --part-tool --out --attempt --enforcing --git --node` |
| `verify aggregate` | Checkout + `--known-failing --refresh-known-failing --vcs --gh --approval --assign-candidate --enforcing` |
| `verify recheck` | `--repository --base --git --green` |
| `image check` | `--from-tests --image --expect --before --repository --base --route --git --codex --codex-home --launcher` |
| `verify aggregate-status` | `--repository --base --git` |
| `verify aggregate-release` | `--repository --base --git --run` |
| `verify --ci-shard` | `--ci-out --git` |
| `observe` | Journal + `--ci --github-repository --github-pull-request --project-folder --antigravity-conversation --codex-home --measurement-line --report-version --main --delivery-pattern --claude-projects --codex-sessions --router-results --router-job-records --verify-results --verify-evidence --queue-runs --record-repository --expect --fetch` |
| `observe emit` | Journal + `--main --kind --name --size --delivery --cut --run --role --class --count --subject --edge --phase --span --wait-reason --format-version --at --no-spec` |
| `observe hook` | `--client` |
| `observe session` | `--role --pull-request --repository` |
| `ui` | `--file`, `--no-open` and the options of `observe` without `--ci --github-repository --github-pull-request --measurement-line --report-version --fetch` |

The plain `route` row covers review and role jobs. Work has its own set of options.
Use `--` before the child command of `slot run`. Arguments after that separator
belong to the child. The observer hook accepts only `--client claude-code` and
exits quietly on unrecognized input so logging cannot prevent a client from starting.

## Project configuration

All listed keys are **stable** within their schema version. Start with
[`schemaVersion` 10](../../packages/schema/config-v10.schema.json) for a project with its own test
commands, a written list of its agents or reviewers for each author. Use version 11 to
[reserve the merge for the owner](configuration-contract.md#reserve-the-merge-for-the-owner) and
version 12 to [share the results of landed changes](configuration-contract.md#share-the-results-of-landed-changes). The
[configuration contract](configuration-contract.md) describes older layers and
the trust boundary. Read `[]` as one item in an array. For a resource, only
`postgres-docker` accepts `container`, `port` and `image`.

<!-- prettier-ignore -->
| Object | Keys |
| --- | --- |
| Root | `schemaVersion githubHost router models credentials security delivery operation evidence review mergeGovernance observation execution work qa agents teamCheck` |
| `router` | `route assignments maxBudgetUsd budgetPolicy timeoutMs effectLevel readConfinement qualificationMaxAgeDays` |
| `router.assignments[]` | `role profiles` |
| `models[]` | `id provider family model effort credentialName endpoint` |
| `credentials` | `names` |
| `credentials.names[]` | `provider name` |
| `security` | `exclude secretPatterns readProfile providerData` |
| `security.readProfile` | `denyPaths allowedTools` |
| `security.providerData[]` | `provider operations sides attachments exclude` |
| `delivery` | `stages` |
| `delivery.stages[]` | `component stage date evidence decision` |
| `operation` | `mode`, `merge` (single-user projects from [v11](../../packages/schema/config-v11.schema.json)) |
| `evidence` | `verify git collection store stack` |
| `evidence.verify` | `unknown growthApproval effectLevel stateDir` |
| `evidence.git` | `approvalRef markerRef contractRef` |
| `evidence.collection` | `recommendAfter` |
| `evidence.store` | `destination` |
| `evidence.stack` | `adapter checks commands environment` |
| `evidence.stack.commands[]` | `name cwd tool wrapper args format reports paths` |
| `evidence.stack.commands[].reports[]` | `files modules optional` |
| `review` | `familyMode familyPolicy required rounds shortCheck fixLevels second acceptNonStrict writtenBy` |
| `review.familyPolicy[]` | `role policy` |
| `review.writtenBy[]` | `role family model profiles` |
| `review.required[]` | `role paths` |
| `qa` | `required` |
| `qa.required[]` | `role paths` |
| `review.second` | `role tags` |
| `mergeGovernance` | `approvers gate verdict` |
| `mergeGovernance.gate` | `effectLevel` |
| `mergeGovernance.verdict` | `effectLevel` |
| `observation` | `destination namespace freeText paths predicate measurementLine collectAfterDelivery`, `shareResults` (single-user projects from [v12](../../packages/schema/config-v12.schema.json)) |
| `execution` | `slots resources` |
| `execution.slots` | `load lanes exclusive acquisitionDeadlineMs runtimeLimitMs reportIntervalMs cancelWaitMs stateDir` |
| `execution.resources[]` | `name provider container port image` |
| `work` | `roles timeoutMs maxConcurrentTurns` |
| `agents[]` | `agent client callerModel profiles` |
| `teamCheck` | Top-level v10 key: `workflow-pr` or `workflow-queue` |

`evaluation` and `pricing` are refused in every version. Omit both.
A price catalog is a separate record.

For single-user GitHub Enterprise (`*.ghe.com` or GHES 3.21+), configuration version 10 also
accepts top-level `githubHost` (an exact lowercase DNS hostname; combining it with `teamCheck`
refuses with `team_check_host`).

## Published records

Each version below is **stable**. Combine a name with a listed version to get
the schema file, for example `verify-plan-approval-v3.schema.json`. Consult
[the schema package](../../packages/schema/package.json) for its exports.
[`price-catalog`](../../packages/pricing/package.json) lives in its own package. The `task` schema of
the repository's private [suite format](../../packages/suite-format/package.json) is not published and
not on this list.

<!-- prettier-ignore -->
| Versions | Record names |
| --- | --- |
| v1 | `ci-dispatch`, `ci-history-run`, `ci-shard-result`, `delivery-proof`, `slot-state`, `verify-aggregate-assignment`, `verify-base-plan`, `verify-dispatch`, `verify-green-record`, `verify-history-index`, `verify-known-failing`, `verify-plan-scaffold`, `verify-step-record`, `verify-step`, `review-round-grant`, `shared-result` |
| v1, v2 | `ci-verify-plan`, `ci-verify-run`, `gate-acceptance`, `gate-decision`, `observer-team-ref`, `observer-team-report`, `stack-request`, `stack-response`, `verify-contract-head`, `verify-marker`, `verify-result`, `price-catalog` |
| v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11, v12 | `config` |
| v1, v2, v3, v4, v5, v6 | `observer-event` |
| v4 | `observer-report` |
| v1, v2, v3 | `result`, `verify-plan-approval` |
| v1, v2, v3, v4 | `review-role-result` |
| v1, v2, v3, v4, v5 | `review-verdict` |
| v2, v3 | `router-job-record` |

A schema describes a single record. Each operation still selects the versions
it can use. For example, a team submits a version 2 contract head. A version 1
fixture cannot authorize a new team delivery. The observer can also write older
report formats 2 and 3 with `--report-version`. Both omit timing details.

Temrax 1.4.0 reads version 5 review verdicts by resolving their shared path lists
and content keys. It still writes only version 4 for new reviews.

## Integration boundaries

- **Stable** integrations use the [adapter contracts](../architecture/adr/0005-interfaces-and-schemas.md),
  the [public router exports](../../packages/router/package.json) and documented CLI exit codes.
  Changing a project policy or losing qualification can still change a verdict.
- **Experimental** interfaces include human-readable diagnostics, local caches,
  probe files and private working files between the merge-queue jobs on the locked Temrax version
  configured on the base branch. Keep the jobs on one tool revision. Use the published record
  versions for exchanging results.
  A client's own transcript format is outside Temrax's control.
