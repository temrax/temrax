For maintainers of Temrax. You do not need this page to use it.

# Capacity and crash recovery

The slot limit prevents simultaneous jobs from taking the same resource. An exclusive
window waits for other holders. If a holder dies, a new job cannot assume the resource is
free merely because its caller disappeared.

The [capacity oracle](../../packages/slots/test/claim-10-oracle.test.ts) checks the load limit
and exclusivity. The [release oracle](../../packages/slots/test/release-oracle.test.ts) checks
when a reservation may be released. See [slot commands](../../packages/cli/README.md#temrax-slot)
for operation and [the host exercise](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/slots-evidence.md#real-workload-on-the-development-host)
for the original coverage. The container case on a Windows host does not establish coverage
on hosted Windows runners without Linux containers.

[Earlier evidence and tables in Git](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/slots-evidence.md)
