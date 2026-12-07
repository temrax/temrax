# Review assignment

`@temrax/review` decides who may review what before any review job runs, above the router. It turns
the family rule into mechanics: by default the first code review comes from a model family other
than every author's. It reads no files, starts no process and writes nothing. The design note is
[`docs/design/review-assignment.md`](../../docs/design/review-assignment.md).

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
