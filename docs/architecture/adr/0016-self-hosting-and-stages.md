# 0016 Self-hosting and control stages

## Status

The owner confirmed all eight decisions and the thresholds. The trusted verifier in decision 4 is also an established architecture constraint.

The operating rules for review and recovery were revised on 2026-12-14.

## Context

A verifier under development could change its own checks or block its own repair. Each control needs an independent tool revision and a way back.

## Decision

1. Treat the Temrax repository as an ordinary user project with its own `temrax.config.json`. There is no special self-hosting code path.
2. Every protective control, including the verification plan, review verdict and gate, provides a non-blocking mode that records its result.
3. Store each control's effect level (`observing` or `required`) in project configuration and its schema. Preserve the guarantees of team mode (record 0011, decision 1). A stage expresses the component's lifecycle in Temrax development. Maturity is the README's display of that stage.
4. Never load the verifier from the candidate. Use a separate tool checkout at the full commit in the protected base's pin. Read the command, pin and stage plan only from the base or trusted tool.
5. Keep the tool commit on the first-parent history of main so a side branch cannot supply an unmerged verifier. Existing tags stay immutable.
6. Use the [single-user repair](../../delivery/recovery.md#repairing-the-pin-or-wrapper) for isolated wrapper, workflow or pin changes. The required workflow checks its subject and successor. CI must pass. Team mode retains the previous good revision under the same protected CI identity. Without a working revision the team merge stays blocked.

7. Require two kinds of evidence before a project makes a control required. Observe agreement on real PRs and run a deterministic independent probe for each protective function at the exact revision to be required, with an independently specified expected result.
8. For self-hosting, `review` and `gate` form the first increment for P5, scheduled as RG in M5 before the rest of the procedure package. They have their own bench evidence covering a permitted merge, a blocked merge, a stale base, independent probes and three recovery cases (the gate throws, blocks everything, or the pin is unknown).

## Consequences

The configuration schema and result formats account for control levels from P1. The phase's test-bench evidence under record 0015, decision 16 establishes the `accepted` stage. An independent protective probe may exercise a permitted success case. Timing five PRs before a change and five after measures elapsed time only. It cannot establish an effect. The pilot after P5 cannot replace the end-to-end synthetic task for each client. The pilot requires neither both clients nor an independent oracle.

Revisit the thresholds after the first measurements. They are five PRs in agreement, three trial router PRs, three pilot packages, 30 minutes from ready for review to merge, and 10 minutes for the full suite. A stage change in either direction needs the owner's decision. In single-user mode an observing gate reports the absence of the merge guarantee. Version 1 defines no procedure for leaving team mode.

Delivery packages decide the configuration field, the pre-npm pin mechanism, where to store observation results, and how to represent replay of merged PR pairs.

The protected base selects the review paths. Follow the [delivery rules](../../../AGENTS.md#project-delivery)
for reviewer independence, fixes and counter-tests. An emergency or stage change still
requires a separate owner decision. The thresholds of decision 7 remain in force.
