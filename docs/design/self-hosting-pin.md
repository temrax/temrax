# Selecting the tool for a delivery

A change to the verifier must pass the verifier that already protects the repository.
The [pin record](../../temrax.pin.json) at the base names one full commit. Its version 2 form
contains only `schemaVersion` and `commit`. A tag cannot redirect execution.

Both launchers and the [queue workflow](queue-gate.md) check the first-parent history of
`main`. A commit reachable only through a merged side branch has no independent delivery
on that history. A missing commit, another checkout revision or a dirty tool checkout stops
the local launch. A candidate pin takes effect only once its rule change has landed.

The base also supplies [the protection stages and review assignments](../../temrax.config.json).
Changing a tool revision leaves those decisions intact. A repair confined to the queue
wrapper, its required workflow or the pin can use the single-user
[repair procedure](../delivery/recovery.md). A product change always needs the ordinary gate.

See [self-hosting](../delivery/self-hosting.md) for installation and submission.
