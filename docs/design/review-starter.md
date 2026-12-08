# Design note: the review starter onto the review path

Scope: Temrax's own reviews move from `temrax route` to `temrax review run`, so that the own gate
finds a verdict record (REQ-REVIEW-005 for the own repository, REQ-GATE-007 for the guard), and the
command guard covers the new merge entrances. It is tooling that enforces the start text's rules.
Not here: the switch of the pin and the configuration (a rule change of its own) and the first own
pull request with the gate in use.

`scripts/pinned-review.ts` ([self-hosting](../delivery/self-hosting.md#running-a-pinned-review))
keeps its own rule: it must equal its copy at the base, so a review whose base predates this change
needs `main` merged first.

## One decision, from the base only

The inputs are read at `--base`, exactly, as before: the pin tag of `temrax.pin.json`, the
`schemaVersion` of `temrax.config.json`, and the last `review` record of its stage plan
(`delivery.stages`), as the gate launcher reads the last `gate` record.

| `review` stage at the base             | configuration | pin tag           | path                                          |
| -------------------------------------- | ------------- | ----------------- | --------------------------------------------- |
| none, `built`, `accepted`, `suspended` | any           | any               | route: the checks and argument list as before |
| `observing` or `required`              | not version 5 | any               | refused `review_unconfigured`                 |
| `observing` or `required`              | version 5     | `pin-1` … `pin-7` | refused `pin_without_review`                  |
| `observing` or `required`              | version 5     | `pin-8` or later  | review                                        |

The rows are read in this order. A `review` record is an object of the list whose `component` is
`review`. "None" also covers a configuration or `delivery` that is no object, a stage plan that is
no list, a last `review` record whose `stage` is no text, and any text other than `observing` and
`required`: only those two exact texts name the review path. Records of other components and
earlier `review` records do not count. "Version 5" is the number 5 exactly (a text `"5"` is not).
The pin tag has the pin form (`pin-` and a number from 1, checked before); its number decides.

Both paths keep the router-stage check, the cross-family allow-list, the slots stage and every check
of the tool checkout. The candidate and working trees are never read for the decision. The first pin
of the review path must contain this change, since its tool runs `temrax review run --vcs github`.

## The review path

The starter builds the argument list itself:

```text
<tool>/packages/cli/src/main.ts review run --vcs github --gh <gh> --repository <--repository>
  --repository-name <owner/name> --pull-request <n> --role <role> --git <git>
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
- The probe record of `route` (`probe-record.json`) has no counterpart on the review path yet:
  `--probe-record` for `review run` is a follow-up.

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

## No silent fallback

On the review path the starter never starts route. Its own refusals exit 3 before any slot or model
call. The review command's exit is the starter's exit (4 when it cannot start); any exit but 0 and 1
(with `--check`: any exit but 0) adds the line `{"starter":"review_path_failed","exit":<n>}` and
`failure: "review_path_failed"`. Exit 1 is the review's answer, not a failure of the path. On the
route path no exit is such a failure. `starter.json` records `path`, the
deciding inputs (`decision`), the pull request, the author model, the authors file, both argument
lists, the exit and `failure`.

## The guard

`scripts/gh-guard.ts` runs before every shell call of both clients:

- `node scripts/pinned-gate.ts …` passes: it is the entrance once the stage plan names the gate. A
  line that names `gh`, also as the value of `--gh`, stays refused as before; agents use the default.
- `temrax gate …` and `temrax gate accept …`, with any adapter, are refused, and so is
  `temrax review run …`: a review must run from the pinned tool, because the gate counts the record
  it writes. `review status`, `route` and `verify` pass.
- Recognition: the line is split into command segments at unquoted `;`, `&`, `|`, redirections,
  brackets and line breaks, with quoted text as one word; as in PowerShell, a quote opened by a
  straight or typographic mark closes with any mark of its family (double or single). A segment
  whose first word (after variable assignments) is the Temrax CLI, a runner (`node`, `pnpm`, `npx`,
  …) or a shell (`bash`, `cmd`, `pwsh`, …) is refused when a word naming the CLI is directly
  followed by `gate`, or by `review run`; a shell's later words are also judged as lines of their
  own (`bash -c "…"`). A word names the CLI when its last path part is `temrax`,
  `temrax.cmd|.exe|.ps1` (bare, in any folder, or as a package specifier, scoped or not, with a
  version or none, such as `temrax@0.4.0` or `@scope/temrax@1`; a scope alone is no program) or
  it ends in a checkout's `cli/src/main.ts` or the installed package's `temrax/dist/src/main.js`. A
  commit message that names the command is one quoted word and passes. A folder that is merely
  called `temrax` and is directly followed by `gate` is refused too: a cheap false positive.
- `pr merge` stays refused by the checked command, `gh pr merge` and `gh api` writes by the guard,
  and a direct merge to `main` is impossible by the repository's rules (merge queue only).

The guard prevents accidental use; it is no boundary against a deliberate bypass.

## Trust boundaries

External, read exactly: the starter's and the CLI's arguments; the pin record and the base
configuration (Git objects at the base); the `origin` URL; Git refs, objects and the tool checkout;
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
- The guard: a refusal and its twin per form.
- A counter-test with an oracle written by a separate author from this note only decides the
  starter's table.
