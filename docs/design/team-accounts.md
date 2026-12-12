# VCS accounts in team records

In team mode the developer attests to a review, the architect approves a plan and an
approver accepts a surface. Each record binds the account that performed that action
to the evidence it already covers ([REQ-TEAM-004](../requirements/team.md),
[ADR-0011](../architecture/adr/0011-operating-modes-and-gate.md), decisions 6, 8 and 9).
The protected base determines the operating mode and the repository's approver list.

## Who acted

The [VCS adapter](vcs-contracts.md) gains one read, `currentAccount(): Promise<string>`
([ADR-0012](../architecture/adr/0012-vcs-and-ci-adapters.md), decision 2). On GitHub the
adapter asks for the login of the user authenticated by its own credential on the configured
host. For bench emulation `vcs-local` reads the account from the bench repository's own Git
configuration (`temrax.account` in the common Git directory, without includes). An
absent or invalid answer or a failed lookup stops the team write. Neither a prompt nor an
option can supply the account. Like the pull request commands, `verify approve` and
`verify confirm` use the local adapter by default and take `--vcs github --gh <path>`
to select GitHub.

A developer can use a [personal or bot login](bot-accounts.md). All approvals require a
[personal account](governance-records.md#forms). The writer keeps the returned spelling
in the canonical record before computing its digest. Compare valid logins of the same
kind in full, ignoring ASCII case. The model profile and declared authors retain
their separate meanings.

## Record versions

Each new version has a closed schema alongside its frozen predecessors. Single-user
writers keep their existing formats and need no account lookup.

<!-- prettier-ignore -->
| Record | Single-user write | Team write |
| --- | --- | --- |
| Review verdict | `verdict` v1, `team: null` | `verdict` v3, `team: { account }` identifies the developer attesting to the result |
| QA or role result | `role-result` v1, `team: null` | `role-result` v3, the same `team: { account }` |
| Plan approval | `plan-approval` v1 | `plan-approval` v3, `subject: null` |
| Confirmation | `plan-approval` v2 | `plan-approval` v3, `subject` holds the predicted merge's base, PR head and tree |
| Surface acceptance | `acceptance` v1, typed `approver.account` and `interactive-text-rule` | `acceptance` v2, platform `approver.account` and `interactive-vcs-account` provenance |
| Gate decision | `gate-decision` v1 | Unchanged v1, derived from the bound inputs |

The two [plan operations](verify-contracts.md) share one record kind. Version 3 requires
`mode: "team"`, `approver: { role, profile, account }` with role `architect` and a non-null
profile, and an explicit `subject`. A confirmation lookup requires all three subject fields
and retains the v2 checks, including agreement with the binding on base and tree.
When the same action approves case growth, `growth.approver` carries the same account
and the repository's approver check applies ([REQ-VERIFY-016](../requirements/verify.md)).
For `within`, `growth.approver` stays null. The server carries the approver through
correspondence or transfer when deriving its own approval, retaining the existing
selection checks and its own environment binding.

Team `gate accept` still requires explicit interactive consent to the displayed revision
and surfaces. The terminal accepts only `yes` as consent. Both the writer and the gate check the account against
`mergeGovernance.approvers`. The [head, tree, contract and image checks](gate.md) still apply.
Only listed approvers can supply owner decisions, acceptances or risk acceptances.
The gate computes a reproducible result from its inputs and records their digests.
It supplies no human approval, so its decision needs no account of its own.

## What a reader can establish

Readers validate each stored version exactly, including historical entries in a mixed
store. A v2 review still counts for a person. Only v3 can attest under a bot login. Admission and confirmation lookup require the protected base configuration and a
matching operating mode. Single-user mode uses v1 approvals and v2 confirmations marked
`single-user`. Team mode requires v3 for both operations. In team mode a record without the
required platform account cannot count, even if an old approval says `team` or a typed
acceptance names a listed account. The check applies on reuse as well as on first use.
A refused latest review cannot make an earlier round effective.

When an open pull request switches to team mode with an effective v1 review, the command
refuses to reuse that review. It cannot start another round while the review is current.
A new head that makes the review stale allows a fresh team review.

<!-- prettier-ignore -->
| Context | Guarantee and limit |
| --- | --- |
| Acting under a credential | When the reader can query the account for that action, it requires a successful lookup and a match. For example, reporting a stored review under another developer's login is refused. |
| Replaying another person's record | The gate checks the bound record, its account and any required authority. A lookup with the queue credential identifies only the runner. It cannot authenticate a historical writer. The digest binds the account to the content but does not prove authorship. |
| Independent plan approval | The account identifies the credential holder. It cannot establish which session used the credential. Approval outside the implementer's session remains a text rule under [REQ-VERIFY-024](../requirements/verify.md). |

The draft pull request itself is the claim. The platform already records its author,
so no separate claim record is needed. Journal attribution belongs to the team observer
work (M7.16). The observer event schema stays unchanged here.
