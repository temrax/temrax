# What a green delivery establishes

Use this guide for the [1.0 interface](compatibility.md) on the development branch.
For an installed release, check [its own evidence](../../CHANGELOG.md).
Read the [open gaps](gaps.md) before choosing a host, review profile or approval process.

## Choose the enforcement point

- **One user, unprotected branch.** `temrax deliver` passes the checked revision to
  the local gate. This catches mistakes in that path. The caller controls local tools
  and credentials. Someone with push rights can use a substitute tool or merge outside
  Temrax. Local success gives no server enforcement.
- **Required merge queue.** Protect the branch and require the queue gate to make
  GitHub check the merge group. An admission check on a pull request cannot stand
  in for verification of the actual merge tree. See [queue setup](merge-queue.md).
- **Team.** The gate binds approvals to eligible accounts and the relevant work.
  Credentials can move between sessions. Two accounts cannot prove two people,
  separate machines or separate sessions. Team review records are bound developer
  attestations under [decision 10](../architecture/adr/0009-security-and-trust-boundaries.md).
  Records fabricated outside the commands are outside that guarantee. The first
  [live team merge with an app](gaps.md#team-and-review) remains unproven.

## Guarantees and evidence

**Mechanics** means the named control checks the condition when enabled and required.
An observing stage reports what it would block. A **text rule** depends on the people
and clients following it. A **measurement** or **trial** covers only the observed
inputs. The [claim register](../requirements/claims.md) gives the full refusal cases,
permitted counterparts, test levels and oracles. The links below open examples.

<!-- prettier-ignore -->
| Claim | Kind | What to rely on | Evidence |
| --- | --- | --- | --- |
| 1 | Mechanics | A required gate checks green evidence for the tree, verdicts for the candidate and required acceptances. See the contract limits below. | [Gate decisions](../../packages/gate/test/bench-table.test.ts) |
| 2 | Mechanics | A stale or unbound plan cannot start. Fixed and risk-based checks cannot be deselected. | [Admission](../../packages/verify/test/claims-2-11-oracle.test.ts) |
| 3 | Mechanics | Reuse requires a bound original result with matching effective inputs. A similar file name or an earlier green alone is insufficient. | [Input changes](../../packages/verify/test/claim-3-oracle.test.ts) |
| 4 | Mechanics | Selection preserves mandatory checks. An unknown mapping cannot justify running nothing. | [Selection](../../packages/verify/test/claim-4-oracle.test.ts) |
| 5 | Mechanics | The strict read profile limits file access to the released view and client runtime. Check [QA inputs](gaps.md#team-and-review) separately. Exclusions follow paths. Copying the same bytes to an allowed path can release them. | [Receiver](../../packages/router/test/claim-5-gegenprobe.test.ts) |
| 6 | Mechanics | Review binds the candidate, view, authors, role and round. A required verdict must meet the family and read policy. See both weaker modes below. | [Eligibility](../../packages/review/test/assignment-gegenprobe.test.ts) |
| 7 | Mechanics | Observation failures leave gaps. Keep reports outside the verification checkout to avoid a dirty tree. | [Observation](../../packages/cli/test/claim-7-router.test.ts) |
| 8 | Mechanics | Protective readers reject unknown versions and invalid records at the checked boundaries. Measurement readers report gaps. | [Boundary cases](../../packages/core/test/boundaries.test.ts) |
| 9 | Mechanics | A job with an unconfirmed end blocks replacement. Cleanup following a helper crash has different evidence from normal exit. | [Platform mechanisms](#platform-evidence) |
| 10 | Mechanics | Acquisitions through one slot store respect capacity and the exclusive window. A crashed holder needs recovery. This project's slot stage is observing. | [Capacity](../../packages/slots/test/claim-10-oracle.test.ts) |
| 11 | Mechanics | The protected base selects policy and the pinned queue tool. Local verification trusts caller-selected executables. | [Provenance](../../packages/verify/test/claims-2-11-oracle-2.test.ts) |
| 12 | Mechanics | Team verification uses the group tree. A changed binding prevents transfer of confirmations or verdicts. The replay exercises the rules offline. | [Concurrent deliveries](../../packages/bench/test/team-mechanics.test.ts) |
| 13 | Measurement | Timing and cost cover recorded activity. Missing data remain gaps. An API equivalent cannot establish an invoice. | [Hand calculations](../../packages/observer/test/analysis.test.ts) |
| 14 | Trial | Python and pytest exercise the shared core on a second stack. Other layouts need their own checks. | [Real runner](../../packages/runner-pytest/test/real-pytest.test.ts) |
| 15 | Trial | Assisted client runs cover specific deliveries. Interruption, resumption and STOP have separate offline evidence. | [Clients and replay](client-runs.md) |
| 16 | Measurement | Independent acceptance, refusal quality and efficiency need a separate experiment after 1.0. | [Measurement setup](../../packages/bench/test/evaluation-window.test.ts) |
| 17 | Text rule | Preserve the owner's criteria. Weakening one needs approval. Check both end-to-end runs by hand. Counts alone cannot prove compliance. | [Order fidelity](../requirements/claims.md#guarantee-case-pairs) |
| 18 | Mechanics | Missing qualification, an unusable report or zero cases cannot satisfy a test obligation. Image evidence covers only the image check. | [Execution](../../packages/verify/test/claim-18-oracle-std.test.ts) |
| 19 | Mechanics | Missing credentials stop calls. Subscription-only routing excludes paid API attempts. Switching requires an eligible failure and restoration before retrying writes. | [Attempt order](../../packages/router/test/claim-19-oracle.test.ts) |
| 20 | Mechanics | Observer records exclude prompts and answers. The team export admits only listed fields. Local reports still need protection. | [Privacy cases](../../packages/observer/test/claim-20-oracle.test.ts) |
| 21 | Withdrawn | SPEC is planning guidance. | [Scope](../requirements/claims.md) |

## Contracts and reviews

- **Declared surfaces and risks (mechanics).** A changed declared surface needs
  its regression evidence or required owner acceptance. A declared risk requires
  its checks and a second review. A team uses an authorized contract. With one
  user, omitting the contract selects repository scope with no risk tags or
  surfaces. The gate cannot infer a missing declaration.
- **Review question (text rule).** The caller supplies the brief. Temrax appends
  scope and records the prompt hash. A required review establishes that an eligible
  reviewer answered that request on the bound view. The gate cannot tell whether
  the caller asked the right question.
- **Weaker review modes (mechanics).** The gate discloses
  **same-family review** when the explicit single-family mode counts a different
  model in the author's family for the first review. A counted **non-strict read review**
  allows the client to read host files outside the view. Claim 5 cannot cover that job.
  Check the [review report](../design/review-command.md) for these disclosures.
- **End of turn (text rule).** In an unpatched Codex client, stopping at the
  requested point relies on instructions. A supervised job's process end has
  separate evidence. [Client probes](router-evidence.md) cover only the tested
  builds, tools and launchers.

## Platform evidence

These are process checks. A successful process check alone cannot qualify
installation, desktop notices or a full delivery. The [platform decision](../architecture/adr/0017-platform-scope-and-installation.md)
defines the required evidence. The [qualification gaps](gaps.md#qualification) remain open.

<!-- prettier-ignore -->
| Host | Mechanism | Current evidence and limit |
| --- | --- | --- |
| Windows x64 | [Job Object](windows-job-containment.md), kill on last handle close | Windows 11 and Server 2025 process evidence and a packaged [install check](releasing.md#windows-install-proof). Local application control policy matters. |
| Linux x64 and arm64 | [Subreaper](posix-job-containment.md), static packaged keeper | x64 process evidence in CI. Native arm64 and container qualification remain open. Helper loss leaves the end unconfirmed. |
| WSL2 x64 | Linux mechanism with Windows interop disabled | Recorded supervision and a [launcher probe](router-evidence.md). This cannot qualify native Linux. |
| macOS | One launchd job per coalition in a logged-in desktop | [Hosted proof](macos-process-proof.md) on macOS 26. Apple Silicon is the target and Intel is best effort. Neither is qualified. |

Temrax makes no promise of byte-exact evidence, defect-free work, full regression
or cross-browser testing on every delivery, sandbox isolation outside qualified
environments, compliance with instructions or superiority over other methods.
