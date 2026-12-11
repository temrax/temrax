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
switch and model fallback of a job goes to the providers of its profiles. A job without a release
(every configuration of versions 1 to 5, and version 6 without `providerData`), or whose provider or
operation is not released, or whose request has attachments the provider may not receive, is
refused before any call. The job's view is built under its provider's release. `temrax doctor
--probe-profiles` applies the same predicate before a probe.
