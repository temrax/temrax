# Review routing evidence

## Environment

The [environment record](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/router-evidence.md#environment) identifies the tested
versions and launchers. A result applies only to its recorded configuration.

## Client qualification

The [client qualification runs](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/router-evidence.md#client-qualification) cover the
native and WSL launchers. Run the [doctor](../../packages/cli/README.md#temrax-doctor)
when the client or launcher changes. A read probe must reach the allowed input and keep
denied inputs out of the view.

## Product probes

The [product probes](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/router-evidence.md#product-probes) used synthetic defects and
excluded inputs. They cover the specific routes recorded there. A successful probe does
not grant permission for a new provider or operation.

## Counter-tests (Gegenprobe)

The [read counter-test](../../packages/router/test/claim-5-gegenprobe.test.ts) and
[release oracle](../../packages/router/test/work-release-oracle.test.ts) test whether the
route can receive the requested data. The [cost bound](self-hosting.md#cost-bound-from-reported-usage)
limits paid attempts.

## Open gaps

A WSL result cannot establish a live review on native Linux. See the
[qualification limits](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/router-evidence.md#open-gaps) before using the probes as
evidence for another platform or client version.

[Earlier evidence and tables in Git](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/router-evidence.md)
