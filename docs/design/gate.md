# Design note: the merge gate

Scope: what the gate requires of a delivery, whether what it received meets it, what it decides
and how the decision is recorded. REQ-GATE-002 to -008, -016, -019, the gate's part of -001,
REQ-PROD-016, REQ-CORE-012; claims 1, 5 (an omitted mandatory item) and 6. Not here: the merge
path and the commands `temrax gate` and `temrax gate accept`, which call what this note defines,
and the platform.

`@temrax/gate` (row 9 of the register) depends on `schema`, `core`, `verify` and `review`, never on
`router` or an adapter. Two functions are pure and never throw for a domain case:
`deriveRequired` and `judgeDelivery`. Three functions read Git and the stores: `surfaceImages`,
`writeAcceptance` and the composition `judgeGate`. The caller passes the router's view and the stack
adapter in as parameters.

## Path prefixes

Review and QA requirements, surface paths and baseline images use `enforcingCovers` from
`@temrax/verify` on every host. For comparison, remove trailing dots and spaces from each
segment and lowercase it on both sides. A folder prefix ending in `/` covers its descendants
and the folder itself, since a link can replace it. Any other prefix covers one path.
`repository` covers every path. Apply the same comparison when checking for changes that
stale a QA plan. Keep the original Git spelling in review views and image digests.
Verify step inputs still use exact spelling and a folder prefix covers descendants only.

## The required set (REQ-GATE-016)

`deriveRequired({ contract, config, changed })` reads only three inputs:

- `contract`: the delivery's contract head, used only when it is an authorized version-2 head;
- `config`: the effective configuration of the base, never of the candidate, resolved without a
  per-run override;
- `changed`: the sorted paths the merge changes on the base, `changedPaths(base, merge commit)` of
  `verify` (no renames, both sides of a move).

Received verdicts, results and acceptances never add to the set or remove from it.

- Each `qa.required` entry needs its own QA result when it covers a changed path. A role
  named in both lists must meet both obligations. The decision lists that role once.
- Each `review.required` entry `{ role, paths }` needs its role, with `paths: true`, when a changed
  path is covered. An empty diff needs no path class.
- `review.second` `{ role, tags }` needs its role with `tags` the contract's risk tags that are in
  `tags`, when there is one. A risk tag with a second assignment configured requires it.
- One assignment per role, sorted by role, with its tags sorted.
- `acceptances`: the sorted IDs of every `owner` surface whose `paths` or `baseline` a changed path
  touches, and of every `regression` surface whose `baseline` a changed path touches.

Without an authorized version-2 head (a version-1 head, none, or one the contract store does not
authorize), tags and surfaces stay empty and the judgement blocks.

## Surfaces and their image (REQ-PROD-016)

A surface's `baseline` is its committed, accepted image state. The image of a surface at a commit
is the SHA-256 (lower-case hex) of the UTF-8 bytes of the canonical JSON text (no white space) of
the list `[path, mode, object]` of every entry of the commit's tree that is not a folder (files,
links and gitlinks), whose path a `baseline` prefix covers, sorted by path in UTF-16 code units.
`mode` is the six-digit mode Git lists, `object` the entry's object ID. No covered entry gives the
image of the empty list. `surfaceImages(git, commit, surfaces)` computes the images of several
surfaces from one listing of the tree.

- `regression`: the run is the criterion. The surface's criterion belongs to the contract head the
  green record is bound to, so the verify reasons below cover it. An acceptance is needed only when
  the diff touches the baseline, because then the accepted image changes.
- `owner`: an acceptance is needed whenever the diff touches the surface's paths or its baseline.

## Acceptances (REQ-GATE-004, -005)

An acceptance names an approver account, the repository, the accepted head, that head's tree, the
image of each accepted surface at that head, and the contract digest. No field names a model.

**The writer.** `writeAcceptance(store, input, config)`, with `input` `{ git, repository,
head, contract, surfaces, acceptedAt }` plus `account` in single-user mode or `vcs` in team
mode, is what the interactive `temrax gate accept` calls. It computes the tree and every image itself; the caller supplies neither. It writes nothing
on any refusal; the first refusal in this order decides:

1. `gate_unconfigured`: the configuration is older than version 5.
2. `ref_collision`: a configured approval, marker or contract ref, or the observation namespace's
   ref root, collides with a governance ref (detail: the kinds).
3. `account_unavailable` if the account is missing or the platform read failed, then
   `approver_unlisted` if the account is absent from `mergeGovernance.approvers` ignoring case.
4. `contract_unauthorized`: the contract head stored under `contract` in the approval store is
   missing, of version 1, or not its package's latest authorized revision in the contract store;
   a store that cannot be read authorizes nothing (detail: verify's refusal code).
5. `surface_unknown`: `surfaces` is empty or names an ID that is no surface of that head.
6. `git_failed`: `head` is not a commit of the repository, or its tree cannot be listed.
7. `invalid_record`: the record reader refuses the built record (detail: the reader's code).
8. `store_refused`: the store refuses the addition (detail: reason, digest, reader code).

The record holds the sorted, unique surface IDs with their images and `acceptedAt` as given.
The same record twice is stored once (`repeated`). Single-user mode takes the typed account
on trust (`interactive-text-rule`). [Team mode](team-accounts.md) reads the account from
the VCS adapter (`interactive-vcs-account`) and only asks for consent. Both writing and
judgement require a personal account before checking the approver list.

**The judgement.** The received acceptances are those of the subject's repository; one received
twice is one. For each required surface, an acceptance names the surface when its `accepted.surfaces`
holds the surface's ID. Each failing check of a naming acceptance gives its reason, with the surface
and the acceptance's digest:

- `acceptance_unlisted`: the approver is not in the base's `mergeGovernance.approvers`, compared
  ignoring case;
- `acceptance_stale`: `accepted.head` is not the subject's head, `accepted.tree` is not the tree of
  the subject's head, or `contract` is not the delivery's contract digest;
- `image_changed`: its image for the surface is not the surface's image at the merge commit.

A naming acceptance without a failing check satisfies the surface: the surface then gives no reason,
and every satisfying acceptance counts. An unsatisfied surface gives the reasons of every
acceptance naming it, or `acceptance_missing` (surface, record `null`) when none names it. An
acceptance counts only for a surface it satisfies; for a surface it does not name it gives nothing.

So the image compared is the one that lands: a base move outside the baseline keeps an acceptance,
a move inside it changes the landing image and needs a fresh acceptance, and so does any new head.

## The judgement

`judgeDelivery(input, config)` answers `{ open, required, counted: { verdicts, results,
acceptances }, verify, disclosures, reasons }`. `open` holds exactly when `reasons` is empty. The
input:

- `subject`: repository, pull request, base, head and the merge tree;
- `changed`, as above;
- `contract`: `{ digest, head, authorized }`, `head` `null` when there is no readable head;
- `verify`: `{ digest, mode, contract, recheck }` or `null`: the green record's digest, its mode
  and bound contract digest, and the answer of `recheck` on the merge commit (`holds` or `stale`);
- `verdicts` and `results`: each `{ digest, record, validity, standing }`. `validity` is the answer
  of the [content or binding check](verdict-record.md#validity) (`effective` or `stale`), or `{ status: 'unknown' }`
  when the composition could not compute it; `standing` is the answer of
  `readProfileStanding(readProfile, reviewSettings(config))` of `@temrax/review` on the record's
  read profile: `{ counts: true, disclosure }`, with `disclosure` `non-strict-read-review` or
  `null`, or `{ counts: false, reason: 'non_strict_unaccepted' }`. The gate never computes either
  rule itself: one rule, one place;
- `acceptances`: each `{ digest, record }`;
- `landing`: `{ headTree, images }`: the tree of the subject's head, and `[{ id, image }]` the image
  of each surface at the merge commit. A required surface without an image here satisfies nothing:
  each acceptance naming it gives `image_changed`.

For a QA assignment the composition reads the pull request title and body from GitHub,
including in the merge queue. It omits only the Evidence section of an unambiguous
template, using the same normalization as planning and review. The GitHub adapter uses
the selected access, including the app installation for preliminary checks. The bare local
adapter has no pull request text and never contacts GitHub. If the text is unavailable,
the sole reason for this assignment
is `qa_order_unreadable`. Without a QA result for this role the reason is `assignment_missing`.
Only `operation: qa` counts. A role call cannot substitute for it.

The latest write with the [current order](review-command.md#planning-qa) and a valid base
decides, including after restoring a previous order. QA can start on an empty draft.
Find the files the pull request changes from its current merge base and keep the ones
covered by the QA role. Compare the plan's bound base with the protected branch tip.
An upstream change to `.temrax/test-concept.md` or one of those files invalidates the plan.
For references on either side of the change, compare paths covered by any required review
role, paths the pull request itself changes, and any tracked symlink path (direct or ancestor)
seen across the comparison snapshots (`base`, `head`, bound base, and branch tip). When only QA
judges the referring file, also compare references in that QA role's scope, including test fixtures
and governing `conftest.py` (in the same or an ancestor folder). A change on the base alone to an
ordinary reference outside those paths keeps the plan. The fallback below still uses the entire QA
scope. References
ignore case and trailing dots and spaces per path segment. Name comparisons and relative
references also ignore `_` and `-`. Relative paths, workspace packages, and full
JavaScript, TypeScript, Vue, Svelte, or Python import paths/module names match both
inside and outside the role's paths; within the role's
paths, string path/module suffixes, referenced file or folder names (with `index`,
`init`, `mod`, `package`, and `main` standing for their folder and themselves, and
`__init__` standing for its folder), and place rules (`conftest.py` for Python files
below it, plus same-extension files in the same or ancestor folder for languages
outside the explicit-import list) also count.
When a judged file uses dynamic loaders or computed import names, an unclassified
Python `import` statement, an unknown bare JavaScript specifier not declared in any
tracked `package.json` and not a Node built-in, a reference hitting or traversing a
tracked symlink, or present-but-unreadable text (non-regular mode, NUL byte, or
invalid UTF-8 on either side), fall back to comparing every path under the role's
required paths on the base. A QA plan stays valid when the default branch moves files
that the judged files do not refer to.

The required review and QA paths across all roles and the role's first assigned profile must still
match the bound configuration. The candidate cannot supply either setting. If the tip had a
different QA rule from the common ancestor at planning time, integrate the tip before replanning.
Changing the head alone leaves the plan current. If no binding matches, use `record_stale`.
An unknown comparison blocks. A current `finished` result passes the state check.
The other states give `result_blocked` and `result_owner_needed`. Review rounds do not
apply to these assignments. Distinct applicable QA records with the same write sequence
conflict (`round_conflict`). The store reader rejects duplicate sequences before a review
can choose a plan or a composed gate can count one.

The QA view uses only files from the merge base. The order and path checks above do
not rebuild a stored QA view under the current provider release or reject base omissions.
After tightening a release, obtain a fresh plan. The [view checks](config-v6-provider-data.md#checking-stored-records-at-the-gate-and-in-review-m1s1d)
for verdicts and other role results have a different scope.

For the remaining assignments the round rules below apply.
The gate evaluates reviews by the verdict line and the base's `review.fixLevels`, using the
[same rule as the review command](review-command.md). It evaluates QA and role results by their
domain state (REQ-GATE-002).
Binding and family are checked on records only, never on comment text (REQ-GATE-003).

Per required assignment, with the roles whose policy is `other-model` last:

1. A record received twice, under one digest, is one record. A role with both verdicts and results
   gives `kinds_mixed` and no other check runs for it. Every role listed in
   `review.familyPolicy`, including `any`, needs a verdict. Only roles without a policy can
   count a role result. No records or a missing required verdict gives `assignment_missing`
   for the role. Otherwise records of the role that share a round, in any round, give
   `round_conflict`, each; then no record of the role decides or counts.
2. The record of the highest round alone decides; an earlier round never counts, even when it is
   still effective. Each failing check below gives its reason, with the role and the record:
   - `binding_mismatch`: the record is bound to another repository or pull request, or a team
     record lacks a valid developer account. A v2 personal login and a v3 personal or
     [bot login](bot-accounts.md) count under the same round and binding rules;
   - `validity_unknown`: `validity` is `unknown`;
   - `record_stale`: `validity` is `stale`;
   - `non_strict_review`: `standing.counts` is `false`; a counting standing adds its disclosure
     when it is not `null`;
   - `content_omitted`: a changed path the role needs is absent from the record's released
     `binding.view.paths`, or an omission names it (an item `base:` or `candidate:` with the path,
     or with a folder above it). A path class needs its covered paths, a risk tag every changed
     path (REQ-GATE-006, claim 5);
   - `changes_requested` applies to `VERDICT: REQUEST_CHANGES` and to `VERDICT: APPROVE` when
     at least one finding has a severity the base requires the author to fix.
   - `result_owner_needed`, `result_blocked`: the result's domain state, so a technically finished
     job with a blocked domain result blocks;
   - `state_unknown`: any other verdict line or state.
3. For a verdict, the family rule on the record: `eligibleUse({ role, authors, used, firstReviews },
config)` of `@temrax/review`, built on the eligibility rule the assignment uses. `used` must be an
   entry of the role's list in the base configuration with the same provider, family and model; an
   override's list does not count. The rule gives at most one reason, the first that applies in
   this order: `role_unconfigured`, the configuration is older than version 5 or the role has no
   family policy or no list; `first_review_missing`, the role's policy is `other-model` and no first
   review counted; `family_ineligible`, any other ineligible use (an author set without an author, an
   author whose family no configured profile has or whose model a profile has under another family,
   a used profile outside the list, or a skip of
   the eligibility rule). A use eligible only through the single-family mark counts and is disclosed
   `same-family-review`.
4. A record counts when it gave no reason. `counted` and the disclosures take counted records only.
   Received records of roles outside the required set change nothing.

The first reviews of an `other-model` role are every counted verdict of a required `other-family`
role; its use must be eligible against each of them. When several `other-family` roles exist, the
review command refuses unless `--first-role` names one, while the gate checks against all of them:
the gate is stricter, never weaker.

At the level of the delivery:

- `gate_unconfigured`: the base configuration is older than version 5.
- `contract_unknown`: no readable contract head, or a version-1 head (unknown state).
- `contract_unauthorized`: a version-2 head that is not its package's authorized contract.
- `verify_missing`: no green record.
- `verify_observing`: a green record of an observing run, whose verify result has `gateValid: null`:
  it does not count as valid.
- `verify_stale`: the recheck does not hold, so a reused result counts only when rechecked on the
  merge commit (REQ-GATE-001).
- `verify_contract_mismatch`: the green record is bound to another contract digest.
- The acceptance reasons above, per required surface.

These reasons name no role. `record` names the record the reason is about: the contract head's
digest (`contract.digest`) for the two contract reasons, the green record's digest for the three
verify reasons of a present green record, the acceptance's digest for the three acceptance reasons
that name one, and `null` for the others. `surface` is the surface's ID for the acceptance reasons
and `null` otherwise.

Reasons take the form of the gate decision record `{ code, role, surface, record }`, unique and
sorted by code, role, surface and record with `null` first. `verify` is the green record's digest
or `null`. Counted digests and disclosures are sorted and unique.

**The reason codes**, owned by the gate, 27: `acceptance_missing`, `acceptance_stale`,
`acceptance_unlisted`, `assignment_missing`, `binding_mismatch`, `changes_requested`,
`content_omitted`, `contract_unauthorized`, `contract_unknown`, `family_ineligible`,
`first_review_missing`, `gate_unconfigured`, `image_changed`, `kinds_mixed`, `non_strict_review`,
`qa_order_unreadable`, `record_stale`, `result_blocked`, `result_owner_needed`, `role_unconfigured`, `round_conflict`,
`state_unknown`, `validity_unknown`, `verify_contract_mismatch`, `verify_missing`,
`verify_observing`, `verify_stale`. A new code is a change of this note.

## Closed by default, no bypass

The gate is open only with a counted record for every required assignment, a satisfying acceptance
for every required surface and a green, rechecked verify result of a required-mode run bound to the
delivery's authorized contract. A missing required check or omitted required content keeps it
closed (REQ-GATE-006). There is no switch of any kind that skips a check (REQ-GATE-007): no input
field, no configuration key and no export, and input keys outside the ones above are never read.

## The decision (REQ-GATE-008, -019)

The effect level is the base configuration's `mergeGovernance.gate.effectLevel` (the default,
`observing`, before version 5). A `required` gate decides `merge` when the judgement is open and
`block` otherwise; an `observing` gate decides `would-merge` or `would-block` and always discloses
`observing-no-merge-guarantee`: it says what it would do, and nothing may merge on it. The verdict
effect level does not change the gate.

The disclosures are the judgement's (`same-family-review`, `non-strict-read-review`) plus the
observing one. Each appears in the composition's answer, in the decision record and in the report.
`same-family-review` follows the family rule above: a counted verdict eligible only through the
single-family mark discloses it; a cross-family verdict discloses nothing; without the configured
single-family mode such a verdict is `family_ineligible`.

`renderGateReport(decision, digest, skipped)` is the decision as English Markdown: the outcome, the effect
level, the subject, each disclosure with its meaning, the reasons, the required set and the inputs.
For [scoped test commands](test-commands.md#which-commands-run), the gate computes the optional
list of skipped commands from the protected configuration and the merge diff. The report names
each omission and its reason. The decision record keeps the same format.

## The decision record

`decisionRecord({ judgement, effectLevel, subject, inputs })` builds the record, pure:

- `decision`, `effectLevel` and `disclosures` as above; `subject` with the merge tree;
- `inputs`: `contract` the delivery's contract digest; `configuration` the SHA-256 of the base
  configuration's bytes; `diff` the SHA-256 of the canonical JSON text of `changed`; `verify` the
  judgement's; `verdicts`, `results` and `acceptances` the counted digests;
- `required` and `reasons` as the judgement gives them.

It has no time field, so two replays of the same inputs give the same text and digest; the store
keeps it once and answers `repeated`. It is written to `refs/temrax/decisions` through
`gitGovernanceStore`. Nothing is cut or widened: a record the record reader refuses (more than 256
assignments, for instance 256 path roles plus the second role, or more than 1024 reasons) is not
written, and the composition refuses `decision_unrecordable`. The gate stays closed.

**No older approval over a newer block.**

1. A decision is output only. No judgement reads `refs/temrax/decisions`, and the merge path merges
   only on the decision it judged in the same run, for that head and merge commit.
2. Every judgement reads the whole record stores, which only grow by compare-and-set, and per role
   the record of the highest round alone decides. A stored block (a later round, a round conflict,
   a second kind) is seen by every later judgement, and no earlier approval outranks it.
3. The composition reads the tips of the verdict, result, acceptance and contract refs before it
   reads the stores, and again after it has written the decision. If one moved, the answer says
   `current: false`, and the merge path judges again instead of merging. The merge path repeats
   this check right before its merge.

## The composition

`judgeGate(input)` reads every input of a judgement, judges, writes the decision and answers.
`input`:

- `git`: the repository holding the base, the head, the merge commit and the stores;
- `subject`: `{ repository, pullRequest, base, head, merge }`, `merge` the merge commit;
- `contract`: the delivery's contract digest. The merge path takes it from the green record, whose
  binding names the contract head the approved plan was bound to; the two guards below keep any
  caller from choosing a weaker contract;
- `green`: the green record's digest, or `null`;
- `verification`: `{ evidence, journal, adapter, checkers }`, the sources of verify's `recheck`, or
  `null` without a green record, as in the merge queue run; a green record without them refuses
  `verify_refused` (detail `recheck_unavailable`);
- `viewOf({ base, head, provider, operation }, config)` returns the router's view of the recorded
  pair under the [provider release](config-v6-provider-data.md) in the subject's base configuration,
  `{ sha256, paths }` with the released paths on either side. A missing release for that provider
  and operation makes the view unavailable (`view_refused`, hence `validity_unknown`).

It reads, in this order:

1. The base configuration from the base commit (`baseConfiguration`), without an override.
2. The tips of the verdict, result, acceptance and contract refs.
3. The contract head stored under `contract` in the approval store, else in the contract store:
   both name a record by the digest of its canonical bytes, so the source changes nothing about
   which head it is. It is authorized when it is a version-2 head and the latest authorized
   revision of its package in the contract store (`checkContract`). Otherwise `contract_unknown` or
   `contract_unauthorized` (first guard). The merge queue run has only the published contract
   store ([queue gate](queue-gate.md), "The queue run of `temrax gate`").
4. The green record from the evidence store: absent, `verify_missing`; else its mode, its bound
   contract (second guard: another digest is `verify_contract_mismatch`) and `recheck` of it on the
   merge commit.
5. `changedPaths(base, merge)`, the merge tree and the tree of the head.
6. The verdicts (`readVerdicts`) and role results (`readRoleResults`) of the pull request, and every
   acceptance of the repository.
7. For verdicts, compare [review content](verdict-record.md#validity) at the proposed merge.
   Use the highest round and cite only the original digest. Combine stored declarations on
   the same work with any current declaration supplied through `--authors`. Check current family
   eligibility even when no paths changed. Role results still use their own pair and movement
   checks. Cache views per pair, provider and operation. An unavailable view or Git object
   gives unknown validity. Read confinement still comes from `readProfileStanding`.
8. The images at the merge commit of every surface of the authorized contract head.

It then judges, builds and checks the record, writes it, reads the tips again and answers
`{ status: 'decided', decision, digest, repeated, current, judgement, report, unknownValidity }`.
`unknownValidity` names each record whose validity is unknown, in closed fields only: its digest,
its pair, the step that failed (`view`, `base_changes`, `head_changes`), and the failure's cause,
class, Git command and helper failure, each a value of a fixed list or `other`
([queue gate](queue-gate.md), "The queue run of `temrax gate`"). No message of the failure is kept.
It is for reports only; the judgement and the record never read it. A technical failure
answers `{ status: 'refused', reason: { code, detail } }` and writes nothing:

- `configuration_refused`: the base configuration cannot be read (detail: the refusal code);
- `ref_collision`: as for the writer;
- `store_refused`: a governance store or its reader refused (detail: the store's reason and detail,
  for instance `round_conflict` with role, round and digests);
- `verify_refused`: the approval, contract or evidence store or the recheck refused (detail: code);
- `git_failed`: a Git read of the subject failed;
- `decision_unrecordable`: the record reader refuses the decision (detail: the reader's code).

Either way the gate is closed. The gate reads no observation data: a healthy, absent or broken
observer changes nothing in a decision.

## The preliminary judgement (row M7.7a)

Under a required queue gate the run's decision on the group commit Q decides
([queue gate](queue-gate.md), "The queue path under `required`"); the local judgement is only a
preliminary check ([record 0011](../architecture/adr/0011-operating-modes-and-gate.md), decision 4), and
a green run the host made, unbound to Q, never counts (decision 5). The preliminary judgement is that check. It may stop a delivery early,
which saves a queue run; it never decides, never publishes and never lets anything merge.

**What it reads.** `judgePreliminary(input)` of `@temrax/gate` takes the composition's input with
`green: null` and `verification: null`, and reads exactly what `judgeGate` reads, in the same
order and through the same readers (steps 1 to 8 above): the base configuration, the record tips,
the contract head, the changed paths, the merge tree and the head's tree, the verdicts, results and
acceptances with their validity and standing, and the surfaces' images. Both share one reading
step, so they cannot read differently. It then judges with `judgeDelivery` and stops: it builds no
decision record, writes into no store, renders no report and reads no tips a second time. Without a
green record its verify reason is `verify_missing` by construction.

**The table.** Every code of `reasonCodes` has one class, `pending` or `stop`:

| Class     | Codes                                                                                           |
| --------- | ----------------------------------------------------------------------------------------------- |
| `pending` | `verify_missing`, `verify_observing`: the evidence the queue run makes is outstanding           |
| `stop`    | every other code, `qa_order_unreadable`, `verify_stale` and `verify_contract_mismatch` included |

A code the table does not name is `stop` (closed by default). A test fails when the table and
`reasonCodes` differ in either direction, so a new reason code is a change of this table.

**The scope stop.** Over the merge the gate judges, the predicted merge of the head into the base,
the paths outside the contract head's `scope` come from `pathsOutsideScope` of `@temrax/verify`.
Any such path gives the preliminary reason `scope_exceeded` with the sorted paths. It is not a
reason code of the gate: it never enters `reasonCodes` or a decision record. Today the green
record carries the scope binding, and after the raise V carries it; this stop only saves a queue run
that would end without evidence.

**The answer.** `preliminaryAnswer(judged, outside)` is pure:

- `evidence_pending` when every reason is `pending` and no path is outside the scope;
- `stopped` otherwise. Its `reasons` are the judgement's reasons of class `stop` in the gate's
  order, then `scope_exceeded` with its paths when there are any;
- `refused` when the composition could not judge: its refusal code and detail
  (`configuration_refused`, `ref_collision`, `store_refused` for a record its reader refuses,
  `verify_refused`, `git_failed`), or a merge that cannot be formed (`merge_conflict`,
  `non_fast_forward`). A contract that is unknown or unauthorized is judged: it is the stop reason
  `contract_unknown` or `contract_unauthorized`.

Every answer names its `pending` reasons too, so the operator sees what the queue run still has to
supply. `stopped` and `refused` both stop the enqueue; only `evidence_pending` lets the launcher go
on.

**Nothing counts.** The answer is an output line, not a record: it has no schema and no store. A
`evidence_pending` answer is no decision and binds nothing: under `required` only the run's
decision on Q lets a delivery land (REQ-GATE-010), and only G publishes (REQ-GATE-011).

**The queue gate's stage.** `queueGateStage(config)` of `@temrax/gate` reads the stage plan of the
base configuration exactly: the last `queue-gate` record of `delivery.stages` is `absent`,
`observing` or `required`; any other stage (`built`, `accepted`, `suspended`) refuses. The
preliminary judgement names the stage in its answer and works under each of the three. The merge
path reads it before it judges: under `required` plain `temrax gate` refuses
`queue_gate_selected` and names `--preliminary`; it judges nothing, reports nothing and merges or
enqueues nothing. Under `observing` and `absent` it is unchanged. `temrax gate accept` does not read
it: the acceptance stays the owner's terminal step. The way back from `required` is the rule pull
request that lowers the record to `observing`, never to another stage: any other stage refuses
both forms. **Two readers of the record:** `queueGateStage` here, and the queue gate's wrapper's own
`stageOf` (`scripts/queue-gate/v<n>/would-run.ts`), which the wrapper keeps because it imports only
its own folder. A change of the record's meaning changes both. G's queue run does not read the
stage.

## Trust boundaries

External, read exactly by the existing readers before they reach the gate: refs, trees and objects
in Git; the governance stores (one unreadable record refuses the whole store); the contract,
approval and evidence stores; the base configuration file. The judgement must be right for every
record its schema admits. Internal, trusted and out of scope: values between Temrax modules, such
as the subject, the digests the caller names, the answer of `viewOf`, the stack adapter, and the
validity, standing and recheck answers.

## Evidence

A refusal and its twin for each case: a hand-written truth table over the required set and the
received records (missing, stale, unknown validity, wrong family, non-strict, blocked domain state,
unknown state); a risk tag with and without its second assignment; an omitted mandatory item; a
technically finished job with a blocked domain result; a received record outside the required set;
the absence of a force switch; acceptances from an unlisted account, for another head, tree, contract
or image, and a changed image after acceptance; `regression` with an unchanged and a changed
baseline; `owner` with a touched surface; observing would-merge and would-block with the disclosure;
same-family review with its cross-family twin; replay identity; a newer block beside an older
approval; the observer healthy, absent and broken; an unknown domain state. Counter-tests with
oracles written by separate authors from this note only decide the truth tables independently.
