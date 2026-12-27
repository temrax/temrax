For maintainers of Temrax. You do not need this page to use it.

# Observation evidence

Observation must leave the underlying delivery and its evidence unchanged. A missing or
unreadable source produces a recorded gap. It cannot stop another component. See the
[observer contract](../design/observation-contracts.md) and the
[original paired runs](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/observer-evidence.md#claim-7-observation-never-blocks-or-alters-evidence).

The [observer tests](../../packages/observer/test/) cover collection, state transitions and
replay. The [event oracle](../../packages/observer/test/event-v3-oracle.test.ts) checks the
record boundary independently. The [command](../../packages/cli/README.md#temrax-observe)
describes the available sources and how to read an incomplete report.
Recorded examples establish replay behaviour only for the inputs they contain.

[Earlier evidence and tables in Git](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/observer-evidence.md)
