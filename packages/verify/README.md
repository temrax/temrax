# @temrax/verify

Verification planning, execution, reuse and record stores for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/verify` powers `temrax verify` and `temrax deliver`. It plans required test and static-check steps against the base commit's configuration, runs them in isolated clean checkouts through `@temrax/supervisor` and `@temrax/slots`, compares reported test cases against collected listings, records canonical SHA-256-addressed green evidence in Git refs, and checks whether an earlier green run still holds after base updates.

## Key capabilities

- **Planning and selection (`basePlan`, `planChange`, `planScaffold`, `mandatoryGroups`):** derives deterministic verification plans from the base configuration, stack adapter and changed paths while preserving fixed and risk-tagged checks.
- **Execution and reuse (`executePlan`, `runVerification`, `recheck`):** runs checks in clean checkouts outside the working tree, verifies that every listed case ran, records canonical green records, and rechecks existing green records without re-running tests when inputs are unchanged.
- **Approvals, markers and team runs:** reads and writes canonical verification, approval, contract and marker records under `refs/temrax/` (`gitGovernanceStore`, `startAggregate`, `finishAggregate`).

How it works inside: [`docs/packages/verify.md`](https://github.com/temrax/temrax/blob/main/docs/packages/verify.md).

Documentation: [Verify contracts](https://github.com/temrax/temrax/blob/main/docs/design/verify-contracts.md) · [Verify command](https://github.com/temrax/temrax/blob/main/docs/design/verify-command.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
