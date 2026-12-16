# Compatibility from Temrax 1.0

Use this list before pinning a script or saving a record for another release.
[Distribution decision 19](../architecture/adr/0010-distribution-and-packaging.md)
covers the CLI, project configuration, published schemas, adapter contracts and
`@temrax/router`. The list describes the 1.0 target. The installed package version
determines which features are available today.

- **Stable** entries keep their meaning across 1.x. Removing one or changing its
  meaning requires a major release.
- **Experimental** entries can change between minor releases. Pin the exact package
  version when relying on them.

Records have their own integer versions. A newer writer does not change the
meaning of an older record. Reject an unknown version on a protective path and
report a gap when reading it for measurement.
