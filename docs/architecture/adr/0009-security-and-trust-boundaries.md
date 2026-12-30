# 0009 Security and trust boundaries

## Status

The owner confirmed decisions 6 and 10 and the missing-credential stop in 4. The other provisions establish the security design. Record 0017 adds decision 11. Record 0018 amends decision 6 for an interactive `temrax ui` session started by a person.

## Context

Temrax runs candidate code, sends approved material to providers and publishes merge decisions. Each operation needs an identifiable trust boundary.

## Decision

1. Load the verifier, selection rules and plugins only from protected configuration or the base. Never load them from the candidate. Run candidate code without publication rights. Only the authorized gate job with its designated CI identity publishes the result, bound to the expected base, head and tested merge tree.
2. The router enforces the data release for every operation, route and fallback. API paths read only Git objects. CLI reviewers read a checkout built from the review view.
3. The effective read profile denies credentials, Git metadata, private host paths and unneeded tools. A failed profile probe blocks the launcher. A fresh checkout alone cannot establish read permissions. Generate both clients' profiles from `security.readProfile`.
4. Load the profile, credential source and permitted endpoint only from the trusted installation or protected repository configuration. Exclude router credentials from bootstrap, agent access and export. A missing credential stops the request without switching to subscription.
5. The router and gate fail closed on unknowns. An ineffective required check is an error in team mode.
6. Adapters provide no sandbox. Out-of-process adapters retain harness permissions. Entry points open no network port. MCP uses stdio only. The monitor communicates only through a local user-bound channel.
7. Limit guarantees delegated to CLI sandboxes to qualified versions and platforms. Each release identifies them and includes a disposable-file probe in `temrax doctor`.
8. Subscription routes are personal. A future server review uses the API route only.
9. The observer stores no prompts or responses. Its journal stays local without transmission. Team refs admit only allowlisted fields (record 0013).
10. Version 1 accepts a bound developer attestation of team review verdicts. Reserved acceptance still requires an approver (record 0011).
11. Temrax runs its own native helpers only from its installed release: a shipped helper whose SHA-256 matches the value pinned in that release, or in contributor mode the helper it built from its own embedded source. Never take a helper from the candidate, the project or a path a caller supplies. Check the helper before every start and refuse before reservation on a mismatch (record 0017).

## Consequences

Exports use an allowlist, redaction and file-only handover. The test bench keeps references, oracles and expected results outside agent access. Delivery packages define exclusions, secret patterns, credential storage, writable directories and profile probes. Qualification of client versions and platforms and licensing obligations of a later core patch remain open. Private quality runs need an owner data release. Development reviews may use each route after its successful probe. Provider-terms checks are not a push or release prerequisite.
