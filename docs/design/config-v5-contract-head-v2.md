# Design note: configuration version 5 and contract head version 2

Scope: the supplier contracts that review and the gate build on. REQ-REVIEW-003, -004, -009, -014;
REQ-GATE-005, -016; REQ-TEAM-001, -006; REQ-PROD-016; claim 8 at every new boundary. Not here: the
verdict, decision, acceptance and QA or role result records, and the commands that write a contract
revision or an acceptance.

**Versions.** Configuration version 5 and contract head version 2 are frozen when the pull request
that adds them merges, like every version before them: the readers, schemas and meaning of
configuration versions 1 to 4 and contract head version 1 stay unchanged beside them.

## Configuration version 5

Version 5 is version 4 plus the sections `operation`, `review` and `mergeGovernance` and the field
`evidence.git.contractRef`. `parseConfig` reads it by its exact version like every other. The
project layer decides the effective version; a per-run override still changes only router fields,
so nothing below comes from an override or from the candidate: verify and the gate read the
configuration of the base. A version-5 result always holds the three sections complete; versions 1
to 4 hold none of them, and `operationSettings`, `reviewSettings` and `mergeGovernanceSettings` of
`@temrax/core/config` return the defaults for them.

| Field                                                                     | Form                                                                                                                                                                                                              | Default                                        |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `operation.mode`                                                          | `single-user` or `team`                                                                                                                                                                                           | `single-user`                                  |
| `review.familyPolicy`                                                     | `[{ role, policy }]`, roles unique; `other-family` (another family than every author's), `other-model` (any family; another model than the first review whenever the role's list has one), `any` (no family rule) | `[]`: a role without an entry is blocked       |
| `review.familyMode`                                                       | `cross-family` or `single-family`, the explicit switch of REQ-REVIEW-014: with `single-family` an `other-family` role takes a model of the authors' family that is none of the authors' models                    | `cross-family`                                 |
| `review.required`                                                         | `[{ role, paths }]`, roles unique; `paths` is `repository` or sorted, unique path prefixes: a change touching them needs an assignment of `role` (the configuration part of the gate's required set)              | `[]`                                           |
| `review.rounds`                                                           | integer from 1 to 10                                                                                                                                                                                              | `2`                                            |
| `review.shortCheck`                                                       | boolean: the last round checks only the fixes                                                                                                                                                                     | `true`                                         |
| `review.fixLevels`                                                        | unique, non-empty list of `blocker`, `major`, `minor`                                                                                                                                                             | `["blocker", "major"]`                         |
| `review.second`                                                           | `{ role, tags }`, tags unique: a contract risk tag in `tags` requires an assignment of `role`                                                                                                                     | `{ "role": "second-review", "tags": [] }`      |
| `review.acceptNonStrict`                                                  | boolean: whether a review run under the `non-strict` read confinement may satisfy a required assignment; set explicitly per repository, with a disclosed weaker guarantee                                         | `false`                                        |
| `mergeGovernance.approvers`                                               | VCS account names (`[A-Za-z0-9][A-Za-z0-9._-]{0,99}`), unique ignoring case                                                                                                                                       | `[]`: nobody accepts or authorizes a narrowing |
| `mergeGovernance.gate.effectLevel`, `mergeGovernance.verdict.effectLevel` | `observing` or `required`                                                                                                                                                                                         | `observing`                                    |
| `evidence.git.contractRef`                                                | a ref of the form of the other evidence refs; it never equals or contains the approval ref, the marker ref or the observation namespace's ref root                                                                | `refs/temrax/contracts`                        |

**Effect levels.** The plan (`evidence.verify.effectLevel`), the review verdict and the gate each
say only whether their recorded outcome binds. Schema checks, checker provenance, data release and
the contract authorization below have no effect level and always apply.

**Presets and the team refusal.** `single-user` keeps the defaults: every effect level stays
`observing`, and the gate discloses that the merge guarantee does not hold. The `team` preset sets
the gate, the verdict and the plan to `required` below the project layer. A layer that states
`operation.mode` `team` together with any of the three at `observing` is refused `invalid_document`
in that layer; the effective result states all of them, so no team configuration runs below its
guarantee (REQ-TEAM-006). The [operating presets](operating-presets.md) also require an
explicit server gate decision and approver accounts for a team.

## Contract head version 2

Version 2 keeps the fields of version 1 (`package`, `scope`, `risks`, `criteria`, `protective`) and
adds:

- `surfaces`: sorted by `id`, each `{ id, mode, paths, baseline, criterion }`. `mode` is
  `regression` or `owner`; `paths` are the sorted, unique path prefixes the surface covers;
  `baseline` the sorted, unique path prefixes of the committed accepted image state; `criterion` a
  criterion ID of the same head that runs the comparison, required for `regression` and `null` or an
  ID for `owner` (REQ-PROD-016).
- `revision`, an integer from 1, and `previous`, the digest of the preceding revision's head,
  `null` exactly at revision 1.
- `authorizer`: `{ role: "architect", profile }` (a model profile ID or `null`) or
  `{ role: "approver", account }`. A model is never an approver.

The digest stays the SHA-256 of the canonical record, so one digest names content, revision and
authorizer.

**Binding.** Authorized revisions live in a contract store under `evidence.git.contractRef`, in the
approval store's form: a commit chain whose tree holds one blob per record, named by the SHA-256 of
its canonical bytes, moved by compare-and-set and only ever added to. Every entry must be a
canonical version-2 head, and the readers check that the store only grew: every commit the tip
reaches holds no entry that the tip lacks or names with another blob, so a later commit that drops
or replaces a revision breaks the store (`contract_store_broken`). `resolveChain(revisions, package,
approvers)` of `@temrax/verify` decides the package's contract among the stored revisions, and
`authorizedContract(store, package, approvers)` applies it to the store:

- The chain is whole: exactly one head per revision 1 to N, each `previous` the digest of the one
  before. Otherwise it is `unauthorized` (`chain_broken`) at the first revision where the chain
  breaks: the missing one, the one with a second head, or the one naming another predecessor.
- An `approver` authorizer must always be listed in the base's `mergeGovernance.approvers`, compared
  without case (`approver_unlisted`); this is checked before the narrowing rule below.
- A revision that **narrows** its predecessor counts only with a listed approver
  (`narrowing_unapproved`). It narrows when it changes `scope`, drops a risk tag, lowers
  `protective`, drops a criterion or a criterion test, drops a surface, changes a surface's mode or
  criterion, or drops a surface path or baseline entry. Entries compare as exact strings, so a
  replaced prefix narrows even when the new one covers more.
- An addendum that only adds counts with either role.
- The package's contract is revision N of a whole chain; a package without a stored revision has
  none.

`storeContract(store, head, approvers)` adds a head only when the readers would then take it as the
package's contract (else `invalid_contract`); a head stored already is written again only while it
is still the package's contract, judged with the approvers given. Verify checks the contract head of
every operation that plans (plan, approve, run, aggregate) with `checkContract` before any adapter
runs: a version-2 head must be its package's contract in the store the base's configuration names,
judged with the base's approvers, else the plan stops `contract_unauthorized`, or
`contract_superseded` for an earlier revision of a whole chain. A base configuration before version
5 names no contract store, so no version-2 head is authorized there. The plan binding's `contract`
field carries the same digest as before; the gate checks a delivery's bound digest with the same
resolver.

**Version-1 heads.** They read and verify exactly as before, stored records and aggregate runs
included. A version-1 head declares no surfaces and carries no authorization: "none declared" is not
"no surfaces", it never enters the contract store, and the gate treats a delivery bound to one as an
unknown state, which blocks. Migration: write revision 1 as a version-2 head with an explicit
`surfaces: []`, authorized like any first revision. This repository's own contracts move only when
the gate is in own use.

**Disclosed limits.** In single-user mode neither the writer of the contract ref nor the
authorizer's name is proven: both are a text rule, like an acceptance. A local move of the ref
itself back to an older commit is not detected (a later commit that drops a revision is). Team mode
makes both mechanics later: a protected ref and the person from the VCS account. These limits belong
in the guarantee table.

## Evidence

Claim 8 at every new boundary: the configuration reader of version 5, the contract head reader of
version 2 and the contract store refuse anything outside their schema, with load cases for
configuration versions 1 to 5 and the team refusal. A counter-test with an oracle written only from
this note, by a separate author, decides the chain and narrowing cases and the configuration cases
independently.
