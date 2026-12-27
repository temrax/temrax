For maintainers of Temrax. You do not need this page to use it.

# Verification evidence

The verifier binds the change, environment and obligations before running them.
[Plan tests](../../packages/verify/test/server-plan.test.ts) and
[transfer tests](../../packages/verify/test/transfer.test.ts) distinguish a complete
single-user selection from a team's approved exclusions. The
[binding oracle](../../packages/verify/test/binding-check-oracle.test.ts) checks that a
different execution cannot stand in for the one requested.

A missing or incomplete receipt cannot serve as a green result. See
[the receipt checks](../../packages/gate/test/verify-run-gegenprobe.test.ts) and
[the server evidence](m7-evidence.md). Counts describe the run. No earlier case count
determines whether the current run passes.

The [bench record](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/verify-evidence.md#limits) gives the adapter and reuse limits
of the measured revision. A replay establishes the behaviour of those recorded inputs.
A new adapter needs its own qualification.

[Earlier evidence and tables in Git](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/verify-evidence.md)
