# The review starter

[The starter](../../scripts/pinned-review.ts) launches `temrax review run` so that the
gate can read the verdict (REQ-REVIEW-005). The launcher must match the copy at the
base. Use a clean main checkout and a separate detached tool at the [pin](../delivery/self-hosting.md#the-pin).

## One decision, from the base only

Read the pin and configuration at `--base`. Check the full tool commit against the
first-parent history of main. A version 2 pin needs only this commit. The version 1
reader also accepts the label for an older tool.

The last `review` stage in `delivery.stages` selects the path. With `observing` or
`required`, a configuration before version 5 fails with `review_unconfigured` and an
old route-only pin fails with `pin_without_review`. A usable pin runs the review.
Other stages select the route path. Both paths enforce the router, slot, tool checkout
and [reviewer independence](#the-role) checks. The candidate has no say in this choice.

## The review path

The starter builds the argument list itself:

```text
<tool>/packages/cli/src/main.ts review run --vcs github --gh <gh> --repository <--repository>
  --repository-name <owner/name> --pull-request <n> --role review --git <git>
  --authors <out>/authors.json --prompt-file <prompt> --result <out>/result.json
  --answer <out>/answer.md --route api-first --caller-provider <provider>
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
  falls back to route.
- `--check` on the review path runs the pinned `temrax review status` with the same target after the
  slot: pin, configuration, the platform's read and the record store are proven without a model call.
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

The family is the one family of the author's provider (`anthropic` for a Claude author, `openai`
for a Codex author) among the base's model profiles: the `family` values of the entries of `models`
that are objects with that `provider`. No such entry, two different values, or a value that is no
text refuses `author_family_unknown`; entries of other providers do not count. The candidate binds the set: a platform head other than
`--candidate` is refused by the assignment (`authors_unbound`) before any job. That the declaration
is true (the model, and no other author) stays a text rule in single-user mode.

## The role

The role is chosen from the base configuration, the author and the path the table decided. Before
it come the router-stage check, the slots stage and the table. On the review path the pull request,
the GitHub CLI and `origin` come before it too. The other provider is `openai` for a Claude author
and `anthropic` for a Codex author.

**The profiles of a role** are read the same way on both paths. `router.assignments` must be a
list. Its first entry that is an object with that `role` must have a `profiles` list with at least
one entry. Each profile must name a model: the first entry of `models` (a list) that is an object
with that `id`. No such assignment, an empty or missing list, or a profile that names no model
refuses `reviewer_not_allowed`.

Some forms count as "no such assignment" too: a configuration, `router` or entry that is no object
(a list is none), and `assignments` that is no list. When `models` is no list, no profile names a
model. Texts compare exactly, without case folding or trimming. A profile names a model when it is
equal to its `id`, compared as `===` compares them.

**Route path.** The role is the author's: `review-of-claude` for a Claude author, `review-of-codex`
for a Codex author. Every model of its profiles must have the other provider as its `provider`;
otherwise `reviewer_not_allowed`.

**Review path.** The role is `review`, the same for every author. The author's route role is not
read. The checks run in this order:

1. The author's family, as in [the authors file](#the-authors-file) (`author_family_unknown`).
2. The policy:
   - `review` of the configuration is an object, and its `familyPolicy` is a list;
   - the first entry of that list that is an object with `role` `review` has the text
     `other-family` exactly as its `policy`;
   - `review` has no key `familyMode`, or it has the text `cross-family` there (a key that holds
     `null` is a key).

   Anything else refuses `review_role_unconfigured`. Under this policy and mode, the review command
   never assigns a profile of the author's family.

3. The allow-list judges the role that is passed. The profiles of `review` are read as above
   (`reviewer_not_allowed`), so a profile that names no model refuses before any family is
   compared. The profiles left for the author are those whose model's `family` is
   not the author's family; the comparison is exact, and a value that is no text never equals it.
   At least one profile must be left, and every one left must have the other provider as its
   `provider`; otherwise `reviewer_not_allowed`. A profile of the author's family is not judged,
   since the policy skips it.

The role is passed as `--role` to `route` on the route path, and to both `review run` and
`review status` on the review path. No refusal falls back to the other path's role or to route.

This repository's configuration names `review` with both reviewer profiles: a Claude author is left
the OpenAI profile, a Codex author the Anthropic one. The configuration's required set names
`review`, so it holds for every author. Verdict records written under `review-of-claude` or
`review-of-codex` stay valid under their own role. They do not satisfy a required `review`, and
`review run --role review` plans round 1 for a pull request that has only such records.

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
- The role ([the role](#the-role)): a Claude author and a Codex author each get `--role review` in
  both review-path argument lists, and the review command's assignment over this repository's
  configuration leaves each one a reviewer of the other family. The route path under a base before
  version 5 keeps the author's role. A base whose `review` has no `other-family` policy, the
  single-family mode, or no allowed profile left refuses before any slot or call, and nothing is
  started.
- A counter-test with an oracle written by a separate author from this note only decides the
  starter's table and its role choice.
