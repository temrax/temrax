# 0006 Standalone router

## Status

The owner confirmed decisions 1, 3, 4 and 8 and the explicit single-family mode in 11. The remaining decisions establish the routing design.

## Context

The router must operate independently and protect every operation, including requests prepared by higher-level components.

## Decision

1. The router has its own entry point, configuration and dependency list. It runs independently of DEFINE, SHIP and the gate.
2. The router runs without the observer. Observer output is optional.
3. The router owns requests, routes, fallback, isolation, attempts and usage. The router itself enforces the data release for every `review`, `qa` and `role` operation, including filters, redaction, a probed read profile, credential source and endpoint. It sends a request only with a bound view.
4. `review` sits above the router and determines the base, candidate, diff, author set, family policy and verdict binding. It may narrow the view and cannot widen it.
5. The router builds the permitted review view from both commit sides and binds its hash, the request and permitted attachments in `result.json`. Omissions remain visible. Apply the same data release to the selected route and every fallback.
6. API and CLI paths read the same material. CLI reviewers receive a fresh checkout made from the review view. They do not read the live checkout.
7. Provider adapters include `openai-agents-api`, `codex-cli` (with `native`, `wsl` and `container` launchers), `claude-cli` and the planned `anthropic-api`. Each registers model identifier, family, supported operations, billing and usage format. Transport, billing, model fallback and operation are independent.
8. Default `api-first` switches to subscription when credit is exhausted. `subscription-only` makes no API call. A missing credential stops `api-first` before any call, without switching to subscription.
9. Read-only reviews fall back only on unavailability. Writing jobs save state before launch and restore it before every fallback.
10. Use a `router` section with its own schema in `temrax.config.json` and the needed parts of `models`, `credentials` and `security`. Standalone operation reads a file containing only these sections under the same schema. Use the `core` loader and read from the installation or protected repository configuration, never the candidate. Layers 1, 3 and 5 apply from P1.
11. `review` writes the bound verdict and reports it through the VCS adapter. For each call the router supplies the attempt, applied profile and hash of the sent view. Review checks family policy before dispatch and the gate checks it before merge. Version 1 provides a declared single-family mode that must be set explicitly in configuration. A model of the same family that differs from every author's model then performs the first code review (record 0011, decision 2).
12. Read confinement profiles (amended 2026-12-06 and 2026-12-07). The Codex CLI runs under one of two read confinement profiles, chosen in the router section of the trusted configuration (`router.readConfinement`) or by the per-run option of `temrax route` (`--read-confinement`), never by the candidate. `strict`, the default, is the allow-list sandbox of the bound view: only the fresh checkout and the client's own runtime paths are readable, no network, and claim 5 holds. For the Codex CLI a passed read-profile probe is remembered under the CLI's state folder instead of running before every review, bound to a key of the client's version and executable digest, launcher and sandbox backend, model, effort and the digest of how Temrax builds the profile, audits the trace and words the probe, and valid for a maximum age (`router.qualificationMaxAgeDays`, default 7 days); a failed probe is never remembered and blocks the job with its trace; `temrax doctor` lists the remembered qualifications and writes one with `--probe-profiles`; other CLI adapters are probed per job. `non-strict`, opt-in, is the client's own read-only mode: the whole file system readable, nothing written, no network, the client features off, and a fixed deny list of credential files as a best effort; no probe runs and claim 5 is not guaranteed for its jobs. Amendment (2026-12-07): by default a `non-strict` job satisfies no required assignment of `review` and the gate; a repository may allow it explicitly in the trusted configuration, never in the candidate, and the result, report and guarantee table then disclose the weaker guarantee, as the single-family mode does in 11. The router itself keeps both profiles available; the decision belongs to `review` and the gate, which read the profile from the job's probe record. `result.json` stays at version 1; the profile and each probe or remembered qualification go to the job's probe record beside it, and a result version 2 naming the profile follows when the observer needs it.

## Consequences

P1 demonstrates the router without a surrounding harness layout, with its suite and replays of routing decisions. Launch processes through the supervisor. P1 settles npm boundaries, the view-building contract, switch reasons by provider and operation, limits and budgets. Version 1 ships the native launcher. The container launcher and Anthropic API adapter follow. A provider-terms check is not a prerequisite for a push or release.
