# Design note: the gate's required set and judgement

Scope: what the gate requires of a delivery, and whether what it received meets it. REQ-GATE-002,
-003, -006, -007, -016, and the parts of REQ-GATE-001 and -019 named below; REQ-CORE-012; claims 1,
5 (an omitted mandatory item) and 6. Not here: acceptances and approvers (REQ-GATE-004, -005), the
surfaces' guarantee (REQ-PROD-016), the observing gate and its disclosure (REQ-GATE-008), the
decision record and its replay, and reading the stores; then the merge path and the command
`temrax gate`.

`@temrax/gate` (row 9 of the register) holds two pure functions, `deriveRequired` and
`judgeDelivery`. They read no file, start no process and write nothing, and they never throw for a
domain case. The package depends on `schema`, `core` and `review`; `verify` joins when the stores are
composed.

## The required set (REQ-GATE-016)

`deriveRequired({ contract, config, changed })` reads only three inputs:

- `contract`: the delivery's contract head, used only when it is an authorized version-2 head;
- `config`: the effective configuration of the base, never of the candidate, resolved without a
  per-run override;
- `changed`: the sorted paths the merge changes on the base, `changedPaths(base, merge commit)` of
  `verify` (no renames, both sides of a move).

Received verdicts, results and acceptances never add to the set or remove from it.

A path prefix ending in `/` covers every path below that folder; any other prefix covers exactly
that path; `repository` covers every path. This is the rule of verify's step input scopes. The gate
holds a copy of it for now; the composition replaces the copy with a single export of `verify`.

- Each `review.required` entry `{ role, paths }` needs its role, with `paths: true`, when a changed
  path is covered. An empty diff needs no path class.
- `review.second` `{ role, tags }` needs its role with `tags` the contract's risk tags that are in
  `tags`, when there is one. A risk tag with a second assignment configured requires it.
- One assignment per role, sorted by role, with its tags sorted.
- `acceptances`: the sorted IDs of every `owner` surface whose `paths` or `baseline` a changed path
  touches, and of every `regression` surface whose `baseline` a changed path touches (its accepted
  image changed).

Without an authorized version-2 head (a version-1 head, none, or one the contract store does not
authorize), tags and surfaces stay empty and the judgement blocks.

## The judgement

`judgeDelivery(input, config)` answers `{ open, required, counted: { verdicts, results }, verify,
disclosures, reasons }`. `open` holds exactly when `reasons` is empty. The input:

- `subject`: repository, pull request, base, head and merge tree;
- `changed`, as above;
- `contract`: `{ digest, head, authorized }`, `head` `null` when there is no readable head;
- `verify`: `{ digest, mode, contract, recheck }` or `null`: the green record's digest, its mode
  and bound contract digest, and the answer of `recheck` on the merge commit (`holds` or `stale`);
- `verdicts` and `results`: each `{ digest, record, validity, standing }`. `validity` is the answer
  of `verdictValidity` on the record's binding (`effective` or `stale`); `standing` is the answer of
  `readProfileStanding(readProfile, reviewSettings(config))` of `@temrax/review` on the record's read
  profile: `{ counts: true, disclosure }`, with `disclosure` `non-strict-read-review` or `null`, or
  `{ counts: false, reason: 'non_strict_unaccepted' }`. The gate never computes either rule itself:
  one rule, one place.

Reviews are judged by their verdict line, QA and role results by their domain state (REQ-GATE-002).
Binding and family are checked on records only, never on comment text (REQ-GATE-003).

Per required assignment, with the roles whose policy is `other-model` last:

1. A record received twice, under one digest, is one record. A role without any received record is
   `assignment_missing`. A role with both verdicts and results is `kinds_mixed`, and nothing else of
   the role is checked. Otherwise records of the role that share a round, in any round, give
   `round_conflict`, each; then no record of the role decides or counts.
2. The record of the highest round alone decides; an earlier round never counts, even when it is
   still effective. Each failing check below gives its reason, with the role and the record:
   - `binding_mismatch`: the record is bound to another repository or pull request;
   - `record_stale`: `validity` is not `effective`;
   - `non_strict_review`: `standing.counts` is `false`; a counting standing adds its disclosure
     when it is not `null`;
   - `content_omitted`: an omission of the record's view names a changed path the role needs (an
     item `base:` or `candidate:` with the path, or with a folder above it). A path class needs its
     covered paths, a risk tag every changed path (REQ-GATE-006, claim 5);
   - `changes_requested`: the verdict line is `VERDICT: REQUEST_CHANGES`;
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
- `acceptance_missing`: one per required surface. Nothing satisfies it here; the acceptance
  judgement replaces this reason.

These reasons name no role. `record` names the record the reason is about: the contract head's
digest (`contract.digest`) for the two contract reasons, the green record's digest for the three
verify reasons of a present green record, and `null` for the others. `surface` is the surface's ID
for `acceptance_missing` and `null` otherwise.

Reasons take the form of the gate decision record `{ code, role, surface, record }`, unique and
sorted by code, role, surface and record with `null` first. `verify` is the green record's digest
or `null`. Counted digests and disclosures are sorted and unique.

**The reason codes**, owned by the gate: `acceptance_missing`, `assignment_missing`,
`binding_mismatch`, `changes_requested`, `content_omitted`, `contract_unauthorized`,
`contract_unknown`, `family_ineligible`, `first_review_missing`, `gate_unconfigured`, `kinds_mixed`,
`non_strict_review`, `record_stale`, `result_blocked`, `result_owner_needed`, `role_unconfigured`,
`round_conflict`, `state_unknown`, `verify_contract_mismatch`, `verify_missing`, `verify_observing`,
`verify_stale`. A new code is a change of this note.

## Closed by default, no bypass

The gate is open only with a counted record for every required assignment and a green, rechecked
verify result of a required-mode run bound to the delivery's authorized contract. A missing required
check or omitted required content keeps it closed (REQ-GATE-006). There is no switch of any kind
that skips a check (REQ-GATE-007): no input field, no configuration key and no export, and input
keys outside the ones above are never read.

## For the composition and the merge path

The composition reads the stores (`readVerdicts`, the role-result reader, `recheck`,
`authorizedContract`), computes `validity` and `standing` per record, judges acceptances in place of
`acceptance_missing`, adds the effect level and `observing-no-merge-guarantee`, and writes the
decision record from this answer. The merge path merges only on an open judgement of a required
gate.

## Trust boundaries

External, read exactly by the existing readers before they reach the gate: records and refs in Git,
the contract store and the configuration files. The judgement must be right for every record its
schema admits. Internal, trusted and out of scope: values between Temrax modules, such as the
validity, standing and recheck answers, the effective configuration, `changed` and `subject`.

## Evidence

A refusal and its twin for each case: a hand-written truth table over the required set and the
received records (missing, stale, wrong family, non-strict, blocked domain state, unknown state); a
risk tag with and without its second assignment; an omitted mandatory item; a technically finished
job with a blocked domain result; a received record outside the required set; and the absence of a
force switch. A counter-test with an oracle written by a separate author from this note only decides
the truth table independently.
