# 0016 Self-hosting and control stages

## Status

The owner confirmed all eight decisions and the thresholds. The trusted verifier in decision 4 is also an established architecture constraint.

The owner amended the recovery step of decision 6 on 2026-12-06; see the last paragraph of Consequences.

## Context

A verifier under development could change its own checks or block its own repair. Each control needs an independent tool revision and a way back.

## Decision

1. Treat the Temrax repository as an ordinary user project with its own `temrax.config.json`. There is no special self-hosting code path.
2. Every protective control, including the verification plan, review verdict and gate, provides a non-blocking mode that records its result.
3. Store each control's effect level (`observing` or `required`) in project configuration and its schema. Preserve the guarantees of team mode (record 0011, decision 1). A stage expresses the component's lifecycle in Temrax development. Maturity is the README's display of that stage.
4. Never load the verifier from the candidate. Run required controls from a fixed tagged revision, the pin, in a separate tool checkout. The launcher reads command, pin and stage plan only from the base or tool checkout.
5. Provide immutable Temrax revisions from P1, identified before npm by a tag and commit. Never move or delete a tag.
6. Provide no bypass switch for `temrax gate`. Single-user mode can lower the configured level or return to the preceding pin. Team mode can only return to the preceding pin under the same protected CI identity. Without a good revision the merge stays blocked.
7. Require two kinds of evidence before a project makes a control required. Observe agreement on real PRs and run a deterministic independent probe for each protective function at the exact revision to be required, with an independently specified expected result.
8. For self-hosting, `review` and `gate` form the first increment for P5, scheduled as RG in M5 before the rest of the procedure package. They have their own bench evidence covering a permitted merge, a blocked merge, a stale base, independent probes and three recovery cases (the gate throws, blocks everything, or the pin is unknown).

## Consequences

The configuration schema and result formats account for control levels from P1. The phase's test-bench evidence under record 0015, decision 16 establishes the `accepted` stage. An independent protective probe may exercise a permitted success case. Timing five PRs before a change and five after measures elapsed time only. It cannot establish an effect. The pilot after P5 cannot replace the end-to-end synthetic task for each client. The pilot requires neither both clients nor an independent oracle.

Revisit the thresholds after the first measurements. They are five PRs in agreement, three trial router PRs, three pilot packages, 30 minutes from ready for review to merge, and 10 minutes for the full suite. Raising a stage needs an owner decision. Evidence of a defect suffices to lower it. In single-user mode an observing gate reports the absence of the merge guarantee. Version 1 defines no procedure for leaving team mode.

Delivery packages decide the configuration field, the pre-npm pin mechanism, where to store observation results, and how to represent replay of merged PR pairs.

Amendment of 2026-12-06: the owner decided that review effort follows risk. Decision 6 keeps its text; its recovery step reads as follows from this date. When a required review reaches no verdict, the maintainer decides between running it again once the cause is gone and running it on another subscription route of the same router. Returning to the preceding pin and lowering a stage stay rule pull requests that contain nothing else; lowering a protection remains the owner's decision. A control that is required applies to the changes that need a review: tests, docs, CI and scripts outside the shipped packages merge on green CI, product code gets one review and one round, and protective functions get one review, at most one narrow round and a counter-test with an independent oracle (start text, section "Delivery"). The evidence thresholds of decision 7 and the stage plan are unchanged.
