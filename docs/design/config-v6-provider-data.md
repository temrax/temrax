# Configuration version 6: the project's data release

Packages M1.S1a2 (the version and its reader) and M1.S1b (its enforcement in the router). REQ-SEC-003:
the project's data release, `security.providerData`, names the allowed providers and data scopes;
without it the router sends nothing.

## Configuration version 6

Version 6 equals version 5 plus one field, `security.providerData`. Every section of version 5
keeps its meaning (operation, review, merge governance, evidence, execution, the team preset), and a
check is "version 5 or later", never one version (`fromVersion5` and the other guards of
`@temrax/schema/config`). Version 7 and above are `unsupported_version`.

Readers at older pins refuse a version-6 file as an unknown version. A repository therefore moves
its own file to version 6 only together with a pin whose reader knows it.

## The release

`security.providerData` is a list of 0 to 256 entries, one per provider, bounded as `credentials.names` is (the schema
compiler accepts no keyed map, so the provider is a field, as in `credentials`):

| Field         | Form                                                                     | Required  | Meaning                                                                                                                          |
| ------------- | ------------------------------------------------------------------------ | --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `provider`    | identifier (a lowercase letter, then up to 63 of `a-z`, `0-9`, `_`, `-`) | yes       | the provider the entry releases to, as `models[].provider` names it; one entry per provider                                      |
| `operations`  | 1 to 3 of `review`, `qa`, `role`, each at most once                      | yes       | the operations whose requests may go to the provider, with every probe, attempt, billing switch and model fallback of their jobs |
| `sides`       | 1 or 2 of `base`, `candidate`, each at most once                         | yes       | the commit sides whose files may go to the provider; a side left out is withheld                                                 |
| `attachments` | boolean                                                                  | yes       | whether attached images may go to the provider                                                                                   |
| `exclude`     | 0 to 256 path patterns of 1 to 256 characters                            | no (none) | file classes withheld from this provider, in addition to `security.exclude`, the fixed exclusions and the secret patterns        |

Rules beyond the schema:

- One entry per provider; in an entry, an operation and a side at most once.
- No other field: a key, an endpoint or a credential name never stands in the release (REQ-SEC-001).
- Every value is checked against the configured secret patterns, as everywhere in the
  configuration (`secret_value`).
- An empty list is a release that allows nothing. An absent field is no release.
- Only the project layer sets it: the per-run override changes router fields only.

The release only narrows. The global exclusions, secret patterns and the fixed exclusions apply to
every provider and are never widened by an entry. `readProfile` stays the client's confinement to
the released checkout.

## Enforcement (M1.S1b)

The router checks the release once, in `dispatch`, before any call: every probe, attempt, billing
switch and model fallback of a job goes to the providers of its profiles, so each of them must be
released for the job's operation. A refusal comes before any call, with nothing sent:

| Refusal                    | When                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| `provider_data_missing`    | no release: every configuration of versions 1 to 5, and version 6 without `providerData`           |
| `provider_data_unreleased` | a profile's provider has no entry, or its entry does not list the job's operation                  |
| `attachments_unreleased`   | the request carries attachments and the release of the job's provider does not allow them          |
| `view_unbound`             | the bound view was built under other release rules than the job provider's (`rulesDigest` differs) |

The release rules of a job are the global rules, then the provider's own `exclude` and its `sides`.
The provider's part applies only to files the global rules released, after their case-collision
check, so it never releases a file the global rules withhold. A side left out, and a file the
provider's own `exclude` names, are withheld (`excluded`), so a change that shows their lines
carries no diff; an added file still shows its candidate lines when the candidate side is
released. A release with both sides and no exclusions of its own gives the same rules, view and
hash as the global rules. Each CLI command that runs a job (`route`, `review run`) builds the
job's view under the release of its first profile's provider. In `review run` the assignment, the
job and the verdict hold that one view, and a stored verdict's view is checked under the release
of the provider that gave it. `temrax doctor --probe-profiles`
applies the same predicate before a probe when `--config-dir` names a configuration: a provider
the release does not name for `review` gets no probe (`blocked`, with the refusal code).

### Checking stored records at the gate and in review (M1.S1d)

The local, preliminary and queue gates and `review` rebuild each stored record's own pair under
the release in the current base configuration. The candidate and the old base supply Git objects
only. The provider is `profile.used.provider`, including after a switch. A verdict requires
`review` and a role result requires its recorded operation. Without that release there is no
authorized view to compare. Even a matching global hash cannot establish validity. The view read
fails with `view_refused`, so the gate reports `validity_unknown` and review cannot plan a round.

The hash includes the view rules. A change to the released sides or provider exclusions gives
`view_changed` even if the same files remain visible. With an unchanged head and view, only base
changes touching a released path on either side give `base_moved_in_view`. Review checks an
existing record before applying the global movement check for a new round. The gate still checks
omitted mandatory content separately.

Within one judgement the base configuration is fixed and has at most one release per provider.
The gate keys cached views and failures by the recorded base and head, provider and operation.
These identify the applicable rules and permission for that judgement. A new judgement starts
with an empty cache.
