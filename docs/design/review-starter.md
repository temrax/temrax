# The review starter

[The starter](../../scripts/pinned-review.ts) launches `temrax review run` so that the
gate can read the verdict (REQ-REVIEW-005). The launcher must match the copy at the
base. Use a clean main checkout and a separate detached tool at the [pin](../delivery/self-hosting.md#the-pin).

## One decision, from the base only

Read the pin and configuration at `--base`. Check the full tool commit against the
first-parent history of main. A version 2 pin needs only this commit. The version 1
reader also accepts the label for an older tool.

Only integer project versions 1 through 10 can select a path. Missing or unknown
versions refuse before stage selection. The last `review` stage in `delivery.stages` selects the path. With `observing` or
`required`, a configuration before version 5 fails with `review_unconfigured` and an
old route-only pin fails with `pin_without_review`. A usable pin runs the review.
Other stages select the route path. Both paths enforce the router, slot, tool checkout
and [reviewer independence](#the-role) checks. The candidate has no say in this choice.

## The review path

The starter builds the argument list itself:

```text
<tool>/packages/cli/src/main.ts review run --vcs github --gh <gh> --repository <--repository>
  --repository-name <owner/name> --pull-request <n> --role review --git <git>
  --authors <out>/authors.json [--profile <id>] --prompt-file <prompt> --result <out>/result.json
  --answer <out>/answer.md --route <api-first | subscription-only> --caller-provider <provider>
  [--claude <file> | --codex <file> --codex-home <home> --launcher native]
```

- `--pull-request` and `--author-model` are required on the review path (`review_input_missing`) and
  recorded but unused on the route path. `--gh` defaults to the place the gate launcher uses; on the
  review path it must exist (`gh_missing`).
- The records repository is `--repository`; the procedure names the main folder, as for
  `temrax gate --vcs github` (a worktree of it writes the same refs). `owner/name` comes from the
  `origin` URL of `--repository` in the form the checked command reads, after trimming white space:
  `https://`, `ssh://git@` or `git@`; a host of letters, digits, dots and hyphens; `/` or `:`; the
  owner; `/`; the name; then optionally `.git` and optionally `/`, nothing else. Owner and name are
  ASCII letters, digits, `_`, `.` and `-`, at least one character each. One trailing `.git` is not
  part of the name as long as a name remains (`r.git.git` is `r.git`; a last part that is `.git`
  alone is the name `.git`). The host must be `github.com` (compared without case). Anything else,
  or no `origin`, refuses `origin_not_github`. The review command then reads the name in its own
  form and refuses, for example, a part that starts with a dot.
- The review command reads its configuration at the platform's base tip, the starter at `--base`;
  they differ only across a change of the stage plan, where the command's own refusals hold. Nothing
  falls back to route. The way of billing follows the reviewer that this configuration selects, so on
  the review path `--base` must be the tip of main that the records repository knows; any other
  base refuses with `base_not_current`, for a review and for `--check`. Fetch before a review, as
  the procedure says. Not covered: main moves on GitHub between that fetch and the command's own
  read.
- `--check` runs the pinned `temrax review status` with the same target, authors file and
  optional profile. It reads the pull request and the record store without starting a job.
  Both commands refuse a current verdict for a different requested profile or set of authors
  with `record_mismatch`. The profile used for the verdict counts even after a fallback.
- The probe record of `route` (`probe-record.json`): `review run` takes `--probe-record` in the
  same form. The starter passes it only with a pin whose CLI has the option.

The CLI side ([review command](review-command.md#githubs-adapter)): `temrax review status|run` take
`--vcs github` and `--gh` as `temrax gate` does, and review the pair (merge base of the base tip and
the head, head), refusing `base_moved_in_view` before any job when the base branch changed a path of
that pair's view since the merge base.

## The authors file

The starter writes `<out>/authors.json` before the review command starts:

```json
{
  "candidate": "<--candidate>",
  "entries": [{ "kind": "author", "family": "<family>", "model": "<--author-model>" }]
}
```

The starter binds the caller to the declared author. For the review path the base must
contain a profile of that provider. All its profiles must declare the family shown below.
A missing, different or ambiguous family fails with `author_family_unknown`.

| Author        | Caller provider | Family   | Route role              |
| ------------- | --------------- | -------- | ----------------------- |
| `claude`      | `anthropic`     | `claude` | `review-of-claude`      |
| `codex`       | `openai`        | `gpt`    | `review-of-codex`       |
| `antigravity` | `google`        | `gemini` | `review-of-antigravity` |

The declaration is bound to `--candidate`. The review command checks that it names the
pull request head before a job. In single-user mode the author is responsible for the
accuracy and completeness of the declaration.

## The role

Both paths read the first matching role in `router.assignments` at the base. Its profile
list must be nonempty. Each entry must name a model by its exact string id in `models`.
The first matching model must have a nonempty family and one of the providers below.
A missing assignment, unresolved profile or unsupported provider fails with
`reviewer_not_allowed`.

**Review path.** Every author uses `review`. After the author check, the first entry for
that role in `review.familyPolicy` must specify `other-family`. The `familyMode` field
must be absent or `cross-family`. A different policy or mode fails with
`review_role_unconfigured`. The starter skips profiles in the author's family and keeps
the remaining profiles in list order. They can span several providers.

- Without `--profile` the first eligible profile determines the client. An empty eligible
  list fails with `reviewer_not_allowed`. The starter leaves the option absent so that the
  review command can use its usual fallback within the same provider.
- With `--profile <id>` the selected profile must be eligible on this list or the starter
  refuses with `profile_not_eligible`. The review command runs that profile alone.
- Both commands use the shared role. A verdict under an author-specific route role does
  not satisfy a required `review`.

**Route path.** The author's route role supplies the entire list to the router.
Every entry must have a different family and provider from the caller. All entries
must have the same provider as the first, including the fallback. A conflicting list
fails with `reviewer_not_allowed`. This path refuses `--profile`.

**Reviewer client.** The chosen provider controls which executable the operator can pass.
The starter checks this before taking a slot and passes clients only to a job.

| Reviewer provider | Accepted client options                                                             |
| ----------------- | ----------------------------------------------------------------------------------- |
| `anthropic`       | Require `--claude <file>` even with API-first billing.                              |
| `openai`          | Optionally supply `--codex <file>` on Windows for the native subscription fallback. |
| `google`          | Omit both client options.                                                           |

Other combinations fail with `invalid_option`. The caller provider stays bound to the author.

**Billing.** The route follows the reviewer's provider, and the caller cannot choose it. A Google
reviewer runs with `--route subscription-only`, so it never starts on the API, where a review would
be billed whenever credit is there; every other reviewer starts with `--route api-first`. The route
path follows the same rule. A Google review also runs with an empty temporary folder of its own,
which the starter removes afterwards and names under `temporaryFolder` in `starter.json`, because
that reviewer's client can read below the folder its environment names as temporary.

## No silent fallback

On the review path the starter never starts route. Its own refusals exit 3 before any slot or model
call. The review command's exit is the starter's exit (4 when it cannot start); any exit but 0 and 1
(with `--check`: any exit but 0) adds the line `{"starter":"review_path_failed","exit":<n>}` and
`failure: "review_path_failed"`. Exit 1 is the review's answer, not a failure of the path. On the
route path no exit is such a failure. `starter.json` records `path`, the
deciding inputs (`decision`), the pull request, the author model, the authors file, both argument
lists, the exit and `failure`.

## Observation trigger

After the review or submission returns, the host's namespace root still determines whether
collection starts. The [measurement line](config-v7-work.md#measurement-line) requires permission
twice. The launcher records an enqueue on this host only when the line is enabled. After a landing,
the detached collector checks again before posting for a recorded submission.

Both checks use the pinned tool's core to resolve the main checkout's configuration and call
`measurementLineEnabled(config, { environment })`. In versions 1 through 6 only the namespace's
`MEASUREMENT_LINE` variable set to exactly `on` enables posting. From version 7 only
`observation.measurementLine: true` enables it. A pin without the decision function may use the
host variable only for a validated version 1 through 6. A failed read or decision leaves the
line off. Neither check changes the tool's result or waits for collection.

## Trust boundaries

External, read exactly: the starter's and the CLI's arguments; the pin record and the base
configuration (Git objects at the base: the stage plan, `models`, `router.assignments`,
`review.familyPolicy` and `review.familyMode`); the `origin` URL; Git refs, objects and the tool checkout;
the platform's answers (the adapter's readers); the review command's exit. Internal, trusted and out
of scope: values passed between Temrax modules.

## Evidence

- Starter tests with an invented tool that records its calls: each row of the table and its twin,
  both argument lists exactly, the author set, a failing review command with no route started,
  a candidate that names or drops the review path never moving it, `--check` on both paths, and the
  review path's argument lists read by the CLI's own option tables.
- CLI tests without helpers (recorded GitHub answers, the Responses API stub, Git as a plain child
  process): `review run --vcs github` writes a verdict bound to (merge base, head); the gate's
  validity rule keeps it effective while main moves outside the view and turns it stale when main
  moves inside, after which no round runs; `base_moved_in_view` before any job and its twin.
- [Role tests](#the-role) check the shared role in both commands and the author-specific
  role on the route path. Missing policies, single-family mode and empty eligible lists
  stop the starter before it acquires a slot or starts a job.
- A separate oracle checks the path, author family and role decisions. A fixed client table
  covers three authors, profile selection, reordered lists and the accepted and refused clients.
  A recording tool checks the author and profile handed to both commands.
