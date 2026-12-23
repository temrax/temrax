# Design note: the review assignment

Scope: who may review what, decided before any review job runs. REQ-REVIEW-001 to -004, -014;
REQ-CORE-012; claim 6 (the family rule as mechanics). Not here: the verdict record and the command
`temrax review` (they write and report what the assignment decides), and the gate.

`@temrax/review` (row 7 of the register: it depends on `schema`, `core` and `router`) holds two pure
functions, `assignReview(input, config)` and `checkUsedProfile(assigned, chain)`. They read no file,
start no process and write nothing. The assignment is no record of its own: it lives in memory, and
the verdict binding takes its parts (`authors`, `assignment.role`, `familyMode`, `view`, `diff`,
`profile`).

## Inputs and their origin

- `config`: the effective configuration of the **base**, never of the candidate. The assignment
  reads `router.assignments` (the role list, which the per-run override may replace), `models`,
  `review.familyPolicy`, `review.familyMode` and `review.writtenBy`; the last three come from the
  project layer only.
- `role`: the role to assign, from the caller.
- `base` and `candidate`: object IDs. `diff`: the digest of the retained original diff.
- `view`: the router's `ReviewView` of `base` and `candidate`. `scope` (optional): the view items
  (`base:<path>`, `candidate:<path>`) the review requires; by default the changed items of the view.
- `authors`: the declared author set `{ candidate, entries }`, each entry `{ kind, family, model }`
  with `kind` `author`, `co-author` or `writer`. That the declaration is true stays a text rule.
- `firstReview`: `{ family, model }` of the profile the first review used, or `null`. Only roles with
  the policy `other-model` read it.

## Checks

In this order; the first that fails decides. Each failure is `{ status: 'blocked', reason: { code,
detail } }` (REQ-CORE-012); the functions never throw for a domain case.

Both functions first read the caller's values exactly once into a plain copy: each field once, and
each list by index, so a hole reads as `undefined` and an iterator the caller set is never used, up
to its bound: 64 author entries and 64 switches (the bounds of the verdict record) and 2^20 scope
items (no router view holds as many). A longer list is outside its form. Every check below and the
answer read the copy only. An input that is no object has no fields and so no role.

1. `review_unconfigured`: the configuration is older than version 5.
2. `role_without_policy`: `review.familyPolicy` has no entry for the role. This holds whatever the
   role list says, also when an override supplies it (REQ-REVIEW-003).
3. `role_unassigned`: `router.assignments` has no entry for the role.
4. `invalid_input`: a value outside its form: object IDs of one length (40 or 64 lowercase hex), the
   diff a digest, a kind outside the three, a family outside the identifier form, a model outside the
   model form of the governance records, 0 or more than 64 author entries, a scope item that is not a
   string.
5. The view (REQ-REVIEW-001). `view_unbound`: the view is not an intact view the router built.
   `view_mismatch`: the view's base or candidate differs from the input. `view_widened`: a scope item
   is not an item of the view. The review may narrow the router's view and never widen it.
6. The authors (REQ-REVIEW-002). `authors_unbound`: the set is declared for another candidate.
   `author_missing`: no entry has the kind `author`. `author_unknown`: an entry's family is the
   family of no configured model profile, or its model is a configured profile's model under another
   family. The detail names the entry's family or model and the remedy, a profile of that family in
   `models`. So a misspelt family never passes as another family.
7. `first_review_missing`: the role's policy is `other-model` and `firstReview` is `null`.
8. Eligibility, per entry of [the list that counts](#the-list-of-a-role) (below). If no entry is eligible: `no_eligible_profile`,
   whose detail names every entry as `{ profile, cause }`.

## The list of a role

The general list of a role is its entry in `router.assignments`. From configuration version 10 on,
`review.writtenBy` can give the role another list for the work of one author: an entry names the role,
`profiles` in their order, and either a `family` or a `model`.

- Only entries of kind `author` choose. Each leads to the entry of its model, else to the entry of its
  family, else to the general list. Strings compare exactly.
- When all of them lead to the same profiles in the same order, that list counts. When they lead to
  different lists, the general list counts: no single author speaks for the others.
- Co-authors and writers do not choose. Eligibility below sees every author as before, so an entry can
  end in `no_eligible_profile` and never in a review that the family policy forbids.
- An override of `router.assignments` replaces the general list and no entry.

`resolveRole` gives this list, and nothing else reads the entries for a choice: not the check of a
stored verdict, the gate or `temrax agents`. A verdict therefore stays valid when an entry changes that
did not choose for its authors. When its own list loses the profile, its use is `profile_unlisted`.

The reader refuses an entry that could never choose (`invalid_reference`): a role without a general list
in the project's own file or without a family policy, a role of `work.roles`, a role that only plans
tests (in `qa.required`, and neither in `review.required` nor `review.second.role`), and a family or a
model of no profile. Neither or both of `family` and `model`, one author twice for a role and a profile
twice in a list are `invalid_document`.

## Eligibility

A is the set of the authors' families and M the set of their models. Strings compare exactly; the
effort is ignored, so one model at another effort is the same model.

- `other-family` in the mode `cross-family` (the default): an entry is eligible when its family is
  not in A; otherwise its cause is `family_shared`.
- `other-family` in the mode `single-family` (REQ-REVIEW-014, set explicitly in the project layer,
  never implied): an entry is eligible when its family is not in A, or when A holds exactly its
  family and its model is not in M. The second kind is marked `same-family-review`. Any other entry
  skips with `family_shared` (the authors' families are mixed, so no family is every author's) or
  `model_shared` (an author's model). The configuration note says this mode "takes a model of the
  authors' family"; this note reads it as follows, explicitly: an entry of another family still
  passes under the mode and ranks first, because it already meets the core of REQ-REVIEW-014, a
  model other than every author's, and the exception is the weaker review. The eligible list is the
  unmarked entries in list order, then the marked entries in list order, so the exception takes
  effect only when no cross-family entry is usable, for example after a fallback.
- `other-model` (a second review, REQ-REVIEW-004): any family. When some entry's model differs from
  `firstReview.model`, the entries with the first review's model skip with `first_review_model`;
  when every entry has that model, all are eligible.
- `any` (image, QA and harness checks): every entry is eligible.

Outside the mode `single-family` with an `other-family` role, the eligible list keeps the order of
the role list.

The result is `{ status: 'assigned', role, policy, familyMode, eligible, authors, view, required,
base, candidate, diff }`: `eligible` lists `{ profile, disclosure }` with `disclosure`
`same-family-review` or `null`; `authors` holds the entries sorted by kind, family and model, without
duplicates; `view` is `{ sha256, paths }`, the router's view hash and the sorted paths of its
released files on either side; `required` is the scope.

## After a fallback

`checkUsedProfile(assigned, { requested, switches })` takes the router's switch chain. The chain must
be an object whose `switches` is a list of at most 64 switches in the router's form (an object with
`kind` `billing` or `model`, and `from` and `to` each with a string `profile` and `billing`); it must
start at `requested`, each switch's `from` must be the previous switch's `to`, and a billing switch
must keep the profile; otherwise `switch_chain_invalid`. The requested profile must be eligible
(`requested_ineligible`), and so must the profile the chain ends at (`fallback_ineligible`): a
fallback to a model the assignment would not have chosen blocks. The answer is the used profile
`{ id, provider, family, model, effort }` and its disclosure.

## Not in V1

A static report in `doctor` of a list for one family that names a profile of that family. The
assignment checks every entry against the declared authors at call time, so such a profile is skipped
with `family_shared`, or passes as an `other-model` second review. `temrax agents` shows who remains. The `doctor`
check of the role lists stays as the governance records note describes it.

## Evidence

A refusal and its twin for each case: a reviewer from an author's family; both second-review list
cases; the single-family pair (the mode not set, or an author's model, blocks; the explicit mode with
another model of the same family passes, marked); the order in the mode `single-family` (the list
[same family other model, other family] gives [other family, same family marked], and in the mode
`cross-family` the same list gives [other family] only); an omitted author and an unknown author; a
co-author from the reviewer's family; an override that lists only ineligible profiles; and a fallback
to an ineligible profile. A counter-test with an oracle written by a separate author from this note
only decides a matrix of author sets, policies, modes, first reviews and switch chains independently,
including a misspelt family with an unknown model and a known model under the wrong family. A second
counter-test, by another separate author, decides the list of a role over author sets, entries,
policies and modes, for a new assignment and for a stored verdict.

The router exports two read-only functions for this package, `isIntactView` and `viewItems`; its
behaviour does not change.
