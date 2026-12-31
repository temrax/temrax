For contributors and integrators reading `@temrax/review` internals. Most users install [`temrax`](../../packages/cli/README.md).

# Review

`@temrax/review` decides who may review what before any review job runs, above the router. It turns
the family rule into mechanics: by default the first code review comes from a model family other
than every author's. It then records the review's outcome as an immutable verdict and decides
whether a verdict still counts. It reads its own package version for audit. The verdict store is passed
in. The design notes are [`docs/design/review-assignment.md`](../design/review-assignment.md)
and [`docs/design/verdict-record.md`](../design/verdict-record.md).

## Assignment

`assignReview(input, config)` takes the effective configuration of the base (never of the
candidate) and:

- `role`;
- `base`, `candidate` and `diff` (the digest of the retained diff);
- `view`, the router's view of both commits, and an optional `scope` of view items the review
  requires (the changed items by default): the review may narrow the view, never widen it;
- `authors`, the declared author set `{ candidate, entries }` with authors, co-authors and writers,
  each with its family and model;
- `firstReview`, the family and model the first review used, read by `other-model` roles.

It answers `assigned` with the eligible profiles in the order to try them, the sorted author set,
the view hash and paths, and the family mode; or `blocked` with a structured reason. The checks run
in a fixed order: the configuration version, the role's family policy (a role without one is
blocked even when an override lists profiles for it), the role list, the input forms, the view, the
authors, the first review, then each role-list entry.

From configuration version 10 on, `review.writtenBy` can give a role a list for the work of one family
or one model. It chooses the list and nothing else. See
[the list of a role](../design/review-assignment.md#the-list-of-a-role).

| Policy         | Eligible entry                                                            |
| -------------- | ------------------------------------------------------------------------- |
| `other-family` | a family other than every author's                                        |
| `other-model`  | any family; not the first review's model while the list has another model |
| `any`          | every entry (image, QA and harness checks)                                |

With `review.familyMode` `single-family`, set explicitly in the project layer, an `other-family`
role also takes a model of the one family all authors share that none of them used. Such an entry
is marked `same-family-review` and ranks after every entry of another family.

## After a fallback

`checkUsedProfile(assigned, { requested, switches })` checks the router's switch chain and answers
the profile the job ended on, with its mark, when the requested profile and that profile are both
eligible. A fallback to an ineligible profile is `blocked` (`fallback_ineligible`).

## The verdict

`writeVerdict(store, input, config)` writes the verdict of a finished review job into the verdict
store (`refs/temrax/verdicts`), bound to the base, head, view, diff, request, attachments,
omissions, author set, role, round, model profile with every fallback, and job result. It refuses
with a structured reason and writes nothing when the configuration is older than version 5, a
governance ref collides with a configured ref, the job did not finish, its parts disagree, the used
profile is not eligible, or another verdict holds the round; the same verdict again changes nothing.
`readVerdicts(store, { repository, pullRequest })` lists a pull request's verdicts by role and
round, and refuses the whole read when the store holds a record it did not write.

The gate recomputes each verdict's [content key](../design/verdict-record.md#validity)
and checks the combined author declarations. A new commit alone preserves the original
approval. A different required path, direct import, order, rule digest or profile requires
the same role to review the delta. The store is the port of `@temrax/core/governance-store`; the entry layer
passes in `gitGovernanceStore` from `@temrax/verify`.

## The original request

In a single-user project, save the user's words verbatim in a UTF-8 file outside the project
and pass it to `temrax review run --request-file <file>`. Use a regular file of 1 byte to
64 KiB without secrets. The review provider receives the quoted text and any branch criteria
in the same request, including when you supply a custom prompt with `--prompt-file`. The
reviewer checks for missing results and whether the tests actually observe them. In findings, reports and answer files, Temrax masks exact request lines of at least 20 characters
after trimming their ends, so shorter lines, paraphrases and partial quotes can remain visible.
The person or agent preparing the file is responsible for copying the request faithfully.

When criteria are present, the approval records whether the reviewer read the user's words.
The command keeps a digest of those words in local state. It normalizes line endings to LF
and trims surrounding whitespace before comparing them. If you supply a file again, changed
words or a missing local note require a new review. Without the option, the command can
reuse the current approval. Projects with no criteria and team projects keep the same
content key as before.

When an approver allows one extra round with `temrax review authorize --request-file <file>`,
supply the same words to `temrax review run --request-file <file>`. Different words cannot
spend that permission.

For a single-user delivery, the gate reports which models supplied the counted approvals.
The delivery proof records whether all required reviewers received the original request.
If one missed it, the change can land but the proof stays open. When the evidence supports
a verified result, the command names the reviewers alongside the checks. It reads the
existing verdicts without starting another review.

## Role results

`writeRoleResult(store, input, config)` writes the result of a finished QA or role job into the
store of role results (`refs/temrax/results`) with the verdict's checks, codes and round rule; its
`state` is the report state the router read, so a finished job whose state blocks is written and
blocks. `readRoleResults(store, { repository, pullRequest })` reads them as the verdicts are read.
`verdictValidity` reads the binding of either record.

## The answer, the rounds and the report

The [design note](../design/review-command.md) describes these pure functions:

- `verdictOutcome(verdict, fixLevels)`: `approve` only for an approval without a finding of a
  severity in `review.fixLevels`.
- `readProfileStanding(readProfile, settings)`: a `strict` record counts; a `non-strict` one only
  with `review.acceptNonStrict`, and then discloses `non-strict-read-review`. The command and the
  gate use this one rule.
- `recordReasons(record, settings)` and `domainAnswer(reasons, effectLevel)`: why a record blocks,
  and whether that blocks under the verdict's effect level (`observing` never blocks and says
  `wouldBlock`).
- `correctedUnits(before, now)`: the pull request's own files whose entry differs between two heads,
  each view read from its merge base. They reopen a verdict that asks for changes.
- `roundBudget(work, history)` counts transitions in the judged entries across linked pull requests
  in store order. A change in criteria or request text also costs a unit, as does a correction
  outside the judged entries that reopens the review. Several changes together cost one unit.
  It returns the charged units, delta and history to bind to a permission.
  `roundUsage(work, history)` returns that same `budget` and the units already `used` before
  the proposed review.
- `planRound(input)`: the next round of a role on a pull request, its required items and delta, or
  `current` while the newest record is effective, or `rounds_exhausted`. `scopeBlock` and
  `scopedPrompt` name the round in the request.
- `renderReport(input)` and `recordDisclosures`: the report text in English or German display
  labels; the records keep the English identifiers.
