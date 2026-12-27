For maintainers of Temrax. You do not need this page to use it.

# Review and gate evidence

The protected base and the changed paths determine the required review. A missing,
unbound or stale verdict cannot satisfy an assignment. The
[assignment](../../packages/review/test/assignment-gegenprobe.test.ts) and
[verdict](../../packages/review/test/verdict-gegenprobe.test.ts) counter-tests exercise
those boundaries independently.

The [preliminary decision](../../packages/gate/test/preliminary-gegenprobe.test.ts)
allows work that only the queue can finish to remain outstanding. Other reasons stop
submission. The [queue decision](../../packages/gate/test/queue-run-gegenprobe.test.ts)
binds the group commit and the published evidence. A single-user delivery keeps its
required path review even when the repository supplies the default scope.

The standalone gate and review have separate [stages](self-hosting.md#stage-plan).
See [the queue evidence](m7-evidence.md) for the controls that decide the merge.

[Earlier evidence and tables in Git](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/review-gate-evidence.md)
