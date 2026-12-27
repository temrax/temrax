# Configuration version 6: the project's data release

Packages M1.S1a2 (the version and its reader) and M1.S1b (its enforcement in the router). REQ-SEC-003:
the project's data release, `security.providerData`, names the allowed providers and data scopes;
without it the router sends nothing.

## Configuration version 6

Version 6 equals version 5 plus one field, `security.providerData`. Every section of version 5
keeps its meaning (operation, review, merge governance, evidence, execution, the team preset), and a
check is "version 5 or later", never one version (`fromVersion5` and the other guards of
`@temrax/schema/config`). Later schema versions (7 through 10) build on version 6.

Readers at older pins refuse a version-6 file as an unknown version. A repository therefore moves
its own file to version 6 only together with a pin whose reader knows it.

## The release

`security.providerData` is a list of 0 to 256 entries, one per provider, bounded as `credentials.names` is (the schema
compiler accepts no keyed map, so the provider is a field, as in `credentials`):

| Field         | Form                                                                                    | Required  | Meaning                                                                                                                          |
| ------------- | --------------------------------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `provider`    | identifier (a lowercase letter, then up to 63 of `a-z`, `0-9`, `_`, `-`)                | yes       | the provider the entry releases to, as `models[].provider` names it; one entry per provider                                      |
| `operations`  | 1 to 3 of `review`, `qa`, `role` in v6 (1 to 4 with `work` from v7+), each at most once | yes       | the operations whose requests may go to the provider, with every probe, attempt, billing switch and model fallback of their jobs |
| `sides`       | 1 or 2 of `base`, `candidate`, each at most once                                        | yes       | the commit sides whose files may go to the provider; a side left out is withheld                                                 |
| `attachments` | boolean                                                                                 | yes       | whether attached images may go to the provider                                                                                   |
| `exclude`     | 0 to 256 path patterns of 1 to 256 characters                                           | no (none) | file classes withheld from this provider, in addition to `security.exclude`, the fixed exclusions and the secret patterns        |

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
of the provider that gave it. `temrax doctor --probe-profiles` (with at least one client model and effort, such as `--claude-model <model> --claude-effort medium`)
applies the same predicate before a probe when `--config-dir` names a configuration: a provider
the release does not name for `review` gets no probe (`blocked`, with the refusal code).

### Checking stored records at the gate and in review (M1.S1d)

For verdicts and non-QA role results, the local, preliminary and queue gates and `review`
rebuild the recorded pair under the release in the current base configuration. The candidate
and the old base supply Git objects only. The provider is `profile.used.provider`, including after a switch. A verdict requires
`review` and a role result requires its recorded operation. Without that release there is no
authorized view to compare. Even a matching global hash cannot establish validity. The view read
fails with `view_refused`, so the gate reports `validity_unknown` and review cannot plan a round.

The hash includes the view rules. A change to the released sides or provider exclusions gives
`view_changed` even if the same files remain visible. With an unchanged head and view, only base
changes touching a released path on either side give `base_moved_in_view`. Review checks an
existing record before applying the global movement check for a new round. The gate still checks
omitted mandatory content separately.

A stored QA plan follows the [QA assignment checks](gate.md#the-judgement). Its input
is the merge base alone. The gate compares the order and covered paths against the
current merge base. It does not rebuild that QA view for a later provider policy or
check its base omissions. Replan after narrowing what a provider may receive.

Within one judgement the base configuration is fixed and has at most one release per provider.
The gate keys cached views and failures by the recorded base and head, provider and operation.
These identify the applicable rules and permission for that judgement. A new judgement starts
with an empty cache.

## The release of a route

For `temrax route` (M1.S1e), the project is `--repository`. Its `temrax.config.json` at the exact
`--base` commit supplies all of `security.providerData`, including operations, sides, attachments
and provider exclusions. Neither the candidate nor the working tree can grant permission.

- Without `--config-dir`, the base supplies the entire configuration.
- With `--config-dir`, the trusted installation supplies assignments, model profiles, credential
  names, endpoints, router settings, global exclusions, secret patterns and `security.readProfile`.
  The base release replaces any installation release, even when absent or empty. Its entries must
  also pass the installation's secret patterns. The same release governs the view and dispatch.
- In both cases the per-run layer can select the route and read confinement only.
  The effective choice `non-strict` requires `router.readConfinement` set to
  `non-strict` in the base commit, even with an installation. A stricter choice is allowed.

Use the existing versioned configuration loader for the base. With an installation, a file
containing only `schemaVersion: 6` and `security.providerData` suffices. No project profile or
assignment is needed. Extracting a field from a rejected document could accept an unknown version,
duplicate entries or invalid scope. A missing or unreadable base document therefore supplies no
release. The route blocks with `provider_data_missing` before any provider request, including a
probe. An empty release, an unlisted provider or an unlisted operation gives
`provider_data_unreleased`. Without an installation, a missing base file leaves no settings to
start a job and gives `provider_data_missing` at command input. Invalid settings needed to run the
job still give `config_refused`.

`doctor --probe-profiles` sends only synthetic probe data and has no repository job. With
`--config-dir` its installation still authorizes the probe for `review`. Without that option
there is no project release to consult. A probe within a route belongs to the project job.
