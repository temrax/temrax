# GitHub App accounts in team reviews

A developer can attest to a review under a personal login or a GitHub App login.
Only people can approve plans or grant acceptance. These roles follow
[ADR-0011, decisions 8 and 9](../architecture/adr/0011-operating-modes-and-gate.md)
and extend the [team account design](team-accounts.md) for
[REQ-TEAM-004](../requirements/team.md). This design covers stored records and
judgement. Enabling app credentials for `review run` is separate work.

## Account grammar and comparison

The acting VCS adapter supplies the whole login. One shared reader classifies an
input as a person, a bot or invalid. Match a string in full, using ASCII characters,
without trimming, case conversion or Unicode normalization.

| Form   | Pattern                             | Length                                             |
| ------ | ----------------------------------- | -------------------------------------------------- |
| Person | `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$` | 1 to 100                                           |
| Bot    | `^[a-z0-9][a-z0-9-]{0,94}\[bot\]$`  | 1 to 95 for the slug, then five literal characters |

The bot form matches the adapter's app slug followed by exactly one lowercase
`[bot]`. Keep the original spelling in the canonical record and its digest.
Lookup failure or an invalid login stops the write. No option, alias or fallback
supplies a replacement.

Compare only valid logins of the same form, ignoring ASCII case over the **whole**
login. Thus `Builder` matches `builder`, and neither matches `builder[bot]`.
The CLI checks this identity when reusing a current review. The queue judges
stored evidence without substituting its own credential for the historical writer.

## Record versions

Only two [governance records](governance-records.md) gain a version. A developer
attests to both. Each v3 schema keeps its predecessor's closed structure and binding
rules and extends only the account form besides the version change.

| Record            | Frozen predecessor                  | New team write                      |
| ----------------- | ----------------------------------- | ----------------------------------- |
| Review verdict    | `review-verdict-v3.schema.json`     | `review-verdict-v4.schema.json`     |
| QA or role result | `review-role-result-v2.schema.json` | `review-role-result-v3.schema.json` |

Review verdicts now use [v4](verdict-record.md#validity), with the same team account
rules as v3 and a content key. QA and role results use v3 for teams and v1 for a
single user. Both kinds keep `team: null` without an account lookup for a single user.
Every team write requires exactly `team: { account }`, including for a person.

The other records keep their versions.

- `verify approve` and `verify confirm` write [plan approvals](verify-contracts.md)
  as the architect. Team v3 requires a personal account and profile. The subject is
  null for an approval and binds the predicted merge for a confirmation. The server
  preserves that actor on transfer. Approved case growth additionally requires the
  same person to be listed.
- Surface acceptance v2 and the approver authorizing a contract revision in
  contract head v2 require people. Configuration v7 keeps its personal approver
  list. At write and judgement, require a person **before** checking membership,
  even if an in-memory list contains the exact bot login. This also excludes bots
  from owner decisions and risk acceptance. Interactive consent remains required
  for acceptance.
- Gate decisions and contract choices bind other records by digest. Neither adds
  a developer account. The PR already identifies the claimant. Journal attribution
  has its own contract.

## Reading a mixed store

Read every entry on each existing ref by kind and exact version. Validate canonical
bytes and digest without rewriting history. A v1 review remains readable but cannot
satisfy a team requirement. A person can attest in v2 or v3, a bot only in v3.
An invalid entry or unknown version refuses the store. Deploy compatible readers
before publishing v3 records.

The gate counts either developer form under the same candidate, view, role,
family, round and result checks. Version confers no priority. An invalid latest
round cannot revive an earlier approval.

## Independent checks

Derive expected outcomes from this table independently of production readers,
schemas and comparison helpers. Exercise both review kinds.

| Input or action                                                                  | Expected outcome                                                               |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Team write by `builder[bot]` or `Builder`                                        | Store v3 with exact spelling and count the valid bound record                  |
| Empty slug, uppercase slug, `builder[Bot]`, repeated suffix or 96-character slug | Refuse. A 95-character lowercase slug with the exact suffix passes             |
| Bot in v2, or v3 with `team: null`                                               | `invalid_document`. Version 4 gives `unsupported_version`                      |
| Valid v2 person and v3 bot in separate required roles                            | Both count. A v1 result in either role blocks the team gate                    |
| Bot as plan architect, growth approver or contract approver                      | Refuse each. A person with the required authority passes                       |
| Reuse by `builder` of a review by `Builder` or `builder[bot]`                    | Accept the first and refuse the second                                         |
| Listed person and a bot injected into the same list                              | Only the person can approve. A configuration containing the bot fails to parse |
| Valid v1, v2 and v3 entries in distinct rounds                                   | Read all three unchanged. A damaged entry blocks the store                     |
| Single-user write with no account source                                         | Same v1 bytes and digest                                                       |

Run the checks against three in-memory mutations. Stripping the suffix must fail
the reuse case, trusting list membership alone must fail the injected-list case,
and a reader dropping v3 must fail the mixed-store comparison of digests.
