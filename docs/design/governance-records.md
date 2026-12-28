# Design note: the record schemas of review and gate

Scope: the records that review and the gate write and decide from (REQ-GATE-003: records only,
never comment text). REQ-REVIEW-005, -006, -008, -013, -014; REQ-GATE-001, -004, -005, -008, -016,
-019; REQ-PROD-016; REQ-CORE-012; claim 8 at every new boundary; and REQ-REVIEW-011 in `doctor`. Not
here: the commands and stores that write the records (review and gate packages), and the decisions
themselves. A server will recompute the same bindings later (REQ-GATE-010), so a record carries
everything its decision rests on.

**Versions.** This note describes the frozen version 1 of each kind.
[Team accounts](team-accounts.md) describes version 2 of the verdict, role result and
acceptance. [Bot accounts](bot-accounts.md) describes version 3 of both developer
records. The gate decision stays at version 1.

Version 4 of the verdict adds `toolRevision` and `contentKey`. The team field is null for a
single user and follows version 3 account rules for teams. The key holds sorted, disjoint
judged and imported unit lists, plus the rules, order and profile digests. Each unit has a
path and two side fingerprints, at least one present. See [validity](verdict-record.md#validity)
for comparison and legacy reconstruction. Role results retain their existing versions.

### Version 5 verdicts

The [version 5 schema](../../packages/schema/review-verdict-v5.schema.json) specifies the
compact verdict and both shared objects. The stored verdict keeps the version 4 fields with
two substitutions. `binding.view.pathsDigest`
replaces `binding.view.paths` and `contentDigest` replaces `contentKey`. Each digest is the
lowercase SHA-256 of a canonical UTF-8 blob in the same tree.

- `review-paths` has exactly `kind`, `schemaVersion` (1) and the sorted, unique `paths` array.
- `review-content` has exactly `kind`, `schemaVersion` (1) and the complete version 4 `contentKey`.
  Two reviews of the same files under different rules, orders or profiles have different keys.

The original `binding.view.sha256` still identifies the released view. The stored compact verdict
digest identifies the round in review, gate and observation. Each blob and the complete inline
verdict must fit the 8 MiB limit. `VerdictLists` applies the reader checks below to one snapshot
and resolves both references before returning a verdict. An isolated compact record cannot
establish a review. Deploy readers, including the pinned gate, before enabling version 5 writes.

## Reader

`@temrax/schema/governance` holds the types, the schemas and the standalone reader,
`parseGovernanceRecord(text, kind)`, with `kind` one of `verdict`, `role-result`, `acceptance`,
`gate-decision` and `contract-choice` (the fifth kind, from the
[published records](published-records.md)). It reads in the order of the verify records' reader:

1. Text above 8 MiB of UTF-8 is `invalid_document`; text that is no JSON (a leading byte order
   mark included) is `invalid_json`; a duplicate key in one object or the key `__proto__`,
   `constructor` or `prototype` is `invalid_document`; a key or string value in a fixed secret shape
   (the recognizers of configuration and router) is `secret_value`.
2. `schemaVersion` is read by the exact value of its number token, as in every reader of this
   package: `1`, `1.0`, `1e0` and `10e-1` are the integer 1. Missing, not a number, a value with a
   fraction, or below 1 is `invalid_document`; any other integer value (`2.0` and `1e400` included)
   is `unsupported_version`. A value is never rounded, so `1.00000000000000000001` is
   `invalid_document`.
3. `kind` must equal the kind asked for, and the document must match the kind's schema exactly:
   every listed field present, no other field, every value in its form and bound. Else
   `invalid_document`.
4. Every string is well-formed Unicode, and the rules of each kind below hold. Else
   `invalid_document`.

The refusal is `GovernanceRecordRefusal` with one of these four codes. A refused record is never
read as empty.

**Digest.** A record's digest is the SHA-256 of its canonical text: JSON with the keys of every
object sorted by UTF-16 code units and no white space, the byte form of the verify records
(`canonicalGovernanceText`, `governanceRecordDigest`). The digest names the whole record, so a
stored record is immutable.

## Forms

| Form       | Value                                                                                                                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| object ID  | 40 or 64 lowercase hexadecimal characters; the object IDs of one record share one length                                                                                                                                                                                 |
| digest     | 64 lowercase hexadecimal characters                                                                                                                                                                                                                                      |
| identifier | `^[a-z][a-z0-9_-]{0,63}$`: roles, profiles, providers, families, efforts, surfaces, risk tags                                                                                                                                                                            |
| account    | `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`, the approver form of configuration version 5                                                                                                                                                                                        |
| repository | 1 to 200 characters; segments of `[A-Za-z0-9][A-Za-z0-9._-]*` joined by `/` (such as `owner/name`)                                                                                                                                                                       |
| model      | 1 to 256 characters, none of them U+0000 to U+001F or U+007F (U+2028 and U+2029 are allowed)                                                                                                                                                                             |
| path       | a repository-relative file path of the verify records: 1 to 1024 characters, segments joined by `/`, no segment `.` or `..`, no empty segment, no leading or trailing `/`, and none of U+0000 to U+001F, U+007F, U+2028, U+2029, `\`, `:`, `*`, `?`, `"`, `<`, `>`, `\|` |
| omission   | `base:` or `candidate:` followed by a path as above that may end with `/` (a withheld folder); the part after the prefix is at most 1024 characters                                                                                                                      |
| job        | `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`                                                                                                                                                                                                                                    |
| timestamp  | `YYYY-MM-DDThh:mm:ssZ` with an optional fraction of 1 to 9 digits before `Z`, naming a calendar date and time that exist (no leap second)                                                                                                                                |
| positive   | an integer from 1 to 2^53 − 1                                                                                                                                                                                                                                            |
| count      | an integer from 0 to 2^53 − 1                                                                                                                                                                                                                                            |

"Sorted" means strictly ascending in JavaScript string order (UTF-16 code units), so sorted lists
hold no duplicates. Objects are sorted by a tuple of fields, compared field by field.

Lengths count Unicode code points. A timestamp's date exists in the proleptic Gregorian calendar,
years 0000 to 9999. Integers, like the version, are read by the exact value of their number token:
`42`, `42.0` and `4.2e1` are the integer 42 and `-0` is 0; a value with a fraction is no integer.
Every string must be well-formed Unicode, so a lone surrogate, escaped or not, is
`invalid_document`.

## The review parts (verdict and role result)

`binding` is what the job is bound to (REQ-REVIEW-005):

| Field         | Form                                                                                                                                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `repository`  | repository                                                                                                                                                                           |
| `pullRequest` | positive                                                                                                                                                                             |
| `base`        | object ID                                                                                                                                                                            |
| `head`        | object ID: the pull request head the job reviewed                                                                                                                                    |
| `view`        | `{ sha256, paths }`: the router's view hash (digest), and the sorted paths of the view on either side (0 to 50000)                                                                   |
| `diff`        | digest of the retained original diff                                                                                                                                                 |
| `request`     | digest of the exact request text (the router's `requestSha256`)                                                                                                                      |
| `attachments` | 0 to 256 digests in the router's order; duplicates allowed                                                                                                                           |
| `omissions`   | 0 to 50000 `{ item, reason }`, `item` an omission, `reason` `excluded`, `redacted` or `unreadable`; sorted by `item`                                                                 |
| `authors`     | the declared author set: 1 to 64 `{ kind, family, model }`, `kind` `author`, `co-author` or `writer`, `family` an identifier, `model` a model; sorted by (`kind`, `family`, `model`) |
| `assignment`  | `{ role, round }`: role an identifier, round positive                                                                                                                                |

`view.paths` lets the gate check from records alone that no base change touches a file of the view
(REQ-REVIEW-006). The declared author set is a declaration: that it is true stays a text rule.

`profile` is the model profile with any fallback actually used: `requested` (identifier), `used`
`{ id, provider, family, model, effort }` (identifiers, `model` a model) and `switches`, 0 to 64
`{ kind, reason, from, to }` with `kind` `billing` or `model`, `reason` `unavailable`,
`credit_exhausted` or `spending_limit`, and `from` and `to` each `{ profile, billing }` (identifier;
`api` or `subscription`). The switches form a chain: the first starts at `requested`; each later one
starts at the profile and billing where the one before ended; a `billing` switch keeps the profile
and goes from `api` to `subscription`; a `model` switch goes to another profile. The chain ends at
`used.id` (with no switch, `requested` equals `used.id`).

`job` is `{ id, result }`: the router job (job form) and the digest of its `result.json` bytes.
`readProfile` is `strict` or `non-strict`, the read confinement the job ran under. `team` is `null`
in version 1. Version 2 requires `{ account }` for the person attesting to the result.
Version 3 accepts a personal login or an exact [app login](bot-accounts.md) in the same
field (REQ-GATE-013, REQ-TEAM-004).

Rule: `binding.base` and `binding.head` have one length.

## 1. `verdict`

The review parts, and:

- `familyMode`: `cross-family` or `single-family`, the family mode the assignment ran under
  (REQ-REVIEW-014);
- `verdictLine`: `VERDICT: APPROVE` or `VERDICT: REQUEST_CHANGES`, the router's fixed form;
- `findings`: `{ blocker, major, minor }`, counts. The fixed English identifiers are persisted; display
  labels belong to the report (REQ-REVIEW-008). No finding text enters a record.

## 2. `role-result`

The review parts, and `operation` (`qa` or `role`) and `state` (`finished`, `owner_needed` or
`blocked`), the domain state the router read from the answer (REQ-REVIEW-013). A role result has no
family mode: QA and role checks have no family rule.

## 3. `acceptance`

- `approver`: `{ account }`;
- `repository`;
- `accepted`: `{ head, tree, surfaces }`: object IDs of one length, and 0 to 256 `{ id, image }`
  (identifier, digest) sorted by `id`. `image` is the digest of the accepted image state of the
  surface: SHA-256 of the canonical text of the list of `[path, mode, object]` of every entry that is
  not a folder (files, links and gitlinks) under the surface's `baseline` prefixes at `tree`, sorted
  by path; the gate computes it ([gate](gate.md), "Surfaces and their image");
- `contract`: the digest of the contract head the acceptance is for;
- `acceptedAt`: timestamp;
- `provenance`: `interactive-text-rule`, the only value of version 1. An acceptance is made only by
  an interactive `temrax gate accept` the approver runs; that the approver is the person behind the
  account stays a text rule in single-user mode. Team mode makes it mechanics in a later version.

The record has no model or profile field: a model never writes an acceptance (REQ-GATE-004).

## 4. `gate-decision`

- `decision`: `merge`, `block`, `would-merge` or `would-block`;
- `effectLevel`: `observing` or `required`;
- `subject`: `{ repository, pullRequest, base, head, tree }`, `tree` the merge tree; the three object
  IDs share one length;
- `inputs`: `{ contract, configuration, diff, verify, verdicts, results, acceptances }`: digests of the
  contract head, the base configuration's bytes and the diff; `verify` the digest of the bound verify
  result or `null`; and the sorted digests of every verdict, role result and acceptance it counted,
  0 to 1024 each;
- `required`: the required set derived from contract head, configuration and diff (REQ-GATE-016):
  `assignments`, 0 to 256 `{ role, paths, tags }` sorted by `role`, with `paths` a boolean (a path
  class of `review.required` needs the role) and `tags` 0 to 256 sorted risk tags that need it; and
  `acceptances`, 0 to 256 sorted surface IDs that need an acceptance;
- `disclosures`: 0 to 3 sorted values of `non-strict-read-review`, `observing-no-merge-guarantee` and
  `same-family-review` (REQ-GATE-019);
- `reasons`: 0 to 1024 structured block reasons `{ code, role, surface, record }` (REQ-CORE-012):
  `code` matches `^[a-z][a-z0-9_]{0,63}$`, `role` and `surface` an identifier or `null`, `record` a
  digest or `null`; sorted by (`code`, `role`, `surface`, `record`) with `null` before any value.
  The gate owns the codes; a verify result without a valid gate check (`gateValid: null` in observing
  mode) does not count as valid and gets a reason of its own.

The record has no time, so two replays of the same inputs give the same record and digest.

Rules:

- each required assignment has `paths: true` or at least one tag;
- `effectLevel` is `observing` exactly when `decision` is `would-merge` or `would-block`, and exactly
  when `disclosures` holds `observing-no-merge-guarantee` (the observing gate says the merge guarantee
  does not hold);
- `decision` is `merge` or `would-merge` exactly when `reasons` is empty, and then `inputs.verify` is
  not `null`.

## 5. `contract-choice`

The contract the operator names for one pull request head in stage 1a of the queue gate:
`repository`, `pullRequest` (positive), `head` (object ID) and `contract` (digest), and no rule
beyond the forms. It names no account and no model. Its schema, and the `record-tips` form beside
it, are compiled from `packages/schema/src/published-schemas.ts`; the
[published records](published-records.md) note describes both.

## Where the records live

The review and gate packages write the records into local Git refs in the form of the verify stores:
a commit chain whose tree holds one blob per record, named by the digest of its canonical bytes,
moved by compare-and-set and only ever added to. One chain per kind, at fixed refs in this version:
`refs/temrax/verdicts`, `refs/temrax/results`, `refs/temrax/acceptances`, `refs/temrax/decisions`
and `refs/temrax/choices` (`governanceRefs`). A writer refuses when one of them collides with a
configured evidence ref or the observation namespace's ref root (`collidingGovernanceRefs`). Which
of them are published for the gate in the merge queue run, and in which form, is the
[published records](published-records.md) note; the acceptances and the decisions stay local.

## `doctor`

`temrax doctor` reports the role-list entries the family policy always skips (REQ-REVIEW-011): check
`review.roles` on the configuration of `--config-dir`, and `review.roles.base` on the base
configuration of `--verify-repository`. In configuration version 5 a role names no author family,
so the entries skipped for every author set are those of a role of `router.assignments` that has no
`review.familyPolicy` entry: the role is blocked (REQ-REVIEW-003). Such roles make the check
`blocked` with the reason `role_entries_skipped` and, per role, the skipped profiles; an operator
step names the fix. A configuration before version 5 has no review section: the check is `not_run`
(`review_unconfigured`). Binding a role to its authors' family, and the check for an entry of that
family, come with the assignment of the review package.

## Evidence

Claim 8 per kind: the valid example reads, the first unknown version is `unsupported_version`, an invalid twin is
refused; every structural mutation, every bound one past its limit and every rule above has a case.
A counter-test with an oracle written only from this note, by a separate author, decides a matrix
of records of the first four kinds independently; the contract choice has its claim 8 cases beside
the published records. The `doctor` check has a probe with a faulty role list
and its twin.
