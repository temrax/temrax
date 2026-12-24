# Attributing the architect's work

A project session can serve several deliveries. For [REQ-OBS-011](../requirements/obs.md),
keep the observations needed to reconstruct their windows and assign each response once.
The result estimates which delivery used the response. It cannot establish who operated
a client. No observation participates in a delivery decision or verification evidence.

A session that names its role ([marks](client-hooks.md#marks-of-the-commands)) needs none of the
following. Its marks place its work in any checkout, with the role it named. The rules here hold for
every other session: they infer an architect from the main checkout. In both cases each response counts
once, and the share of a change stays an estimate.

## What supplies a time

Collect alongside the existing [record sources](observation-contracts.md#selecting-the-sources).
Use the configured local stores and the exact record readers. For a store write, walk the
validated linear history at the same tip as the records. Match the first addition of each
canonical blob by SHA-256 and use that commit's UTC committer time, at second resolution.
Read additions in a batch. A shallow boundary cannot establish when inherited blobs arrived.
A repeated write of an existing digest supplies no new time.

| Observation  | Required binding and clock                                                                                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract     | An architect-authorized version 2 head in a valid revision chain supplies the package and the time it entered the contract store.                                                                                    |
| Review       | A stored verdict supplies its write time. Match the repository, pull request and reviewed head using the existing landing witnesses. Match a router job by result digest. The job alone has no clock.                |
| Submit       | Use the first write of the local gate decision for the bound repository, pull request and head. Its contract digest must identify the same package. This measures a submission attempt, including a blocked attempt. |
| Confirmation | Use `approvedAt` of a validated plan confirmation with a subject, matching package and contract digest. A plan approval without a subject supplies no confirmation.                                                  |
| Worker       | Reuse both edges of a [bound turn](observing-work.md) with matching run and delivery. These edges can delimit a delivery but cannot identify the architect's session.                                                |
| Client       | Use [hook visits and turn edges](client-hooks.md) to locate the session and bound activity. A hook alone establishes no delivery.                                                                                    |

Review and gate writes measure when the records became available. They provide no job
duration. Never substitute observation time, an arbitrary file timestamp, a branch, a
pull title or the start of an unrelated session. Keep independent measurements from an
untimed record. Report a missing clock as `time/missing_time` and an absent or ambiguous
delivery as `attribution/missing_source`. Reject malformed and unsupported records through
the existing source gaps. A later binding can resolve only the matching provisional gap.

In single-user mode a merged pull request can supply the interval without a contract or a
confirmation. Match the observed opening and merge to the delivery, pull number and commit
on the main line. Use the platform times, since a queued commit can predate the merge.
Require one eligible primary session at opening and stay within that visit and its closed
turns. Unplaced responses remain unattributed. Team mode keeps its account requirement.

## Journal change

A store write is a point. It needs a record digest, a delivery and the kind of action,
independently of any session that may turn up later. A session placement needs to refer
to the observation that established it. Neither fact has a duration. A `time_span` start
with a session and work unit would let the existing attribution reader assign responses
until an end appeared. A synthetic pair would add a measured span to the process report.
The [frozen event contracts](../../packages/schema/README.md#observer-event-contract)
have no such point kinds. Version 3 is specific to hooks. The private version 4 envelope
admits only versions 1 through 3.

Add exactly two schema files in `packages/schema/`.

| New file                        | Predecessor                     | Purpose                                                                          |
| ------------------------------- | ------------------------------- | -------------------------------------------------------------------------------- |
| `observer-event-v5.schema.json` | `observer-event-v3.schema.json` | Local point observations and matching journal entries.                           |
| `observer-event-v6.schema.json` | `observer-event-v4.schema.json` | Private account envelope and matching journal entry for a version 5 observation. |

Version 5 keeps the common event and journal fields, exact version and calendar checks,
size bound and closed objects. Both times are required UTC instants. Use adapter
`architect-window`, adapter version 1, format `1` and a null client version.
Only the following context and payload members are admitted.

| Kind                | Context               | Payload                                                                                                |
| ------------------- | --------------------- | ------------------------------------------------------------------------------------------------------ |
| `delivery_activity` | `delivery` identifier | `action` in `contract`, `review`, `submit`, `confirmation` and `record` digest of the checked record   |
| `session_place`     | `session` pseudonym   | `observation` event digest and `primary` (boolean or null) from comparison with Git's primary worktree |

For placement use a timed file observation at the beginning of a visit or a checked hook.
Require the referenced event's stream, session and time to agree. An exact primary
match gives `true`, a known different root gives `false` and an unresolved place gives
`null`, breaking continuity. Store no paths, file names,
raw session IDs, prompts, replies, notes or source objects. Derive IDs from the adapter,
kind and source identity (action and record digest, or referenced event ID). Exclude
versions and collection time. A conflicting reading gives a gap. Replay uses the journal
alone, after duplicate and conflict handling, including when hooks arrive late.

Leave the exact readers for earlier versions intact. Accept mixed local versions 1, 2, 3
and 5. In a private [team journal](team-observer.md), keep writing version 4 around older
events. Read version 6 only with the matching account and a version 5 inner event.
Hash the original stored lines through each transition. Neither new kind enters a team ref.
Only the existing restricted usage projection carries the resulting attribution.

## Windows and costs

1. Work within one stream and private account. A candidate visit must be in the primary
   checkout. Respect switches, unknown places and session ends. Use closed hook turns
   when available. Before hooks, require timed responses bracketing an action in the
   same uninterrupted visit. A lone file start proves no duration.
2. A contract or confirmation identifies the architect's work only when exactly one
   eligible session covers the action. Treat ambiguous sessions as a gap. In team mode
   only a confirmation with the collecting account as approver can establish the role.
   Check that match before writing the event. A contract alone carries no architect account.
3. Within that visit, group the evidenced points by delivery. Include bound review,
   submit and worker points for that delivery within the visit. With closed turns,
   use the union of turns containing a point. Otherwise use the interval from the
   earliest to the latest distinct point, clipped to the visit. A single point without
   a closed turn gives a time gap. Never bridge a missing turn after hooks start.
   Use half-open intervals throughout. A closed `observe emit` architect work span
   can add an interval for that delivery within the proven visit.
4. Retain explicit attribution, cut and run bindings, worker conversation and Git windows,
   and the existing suppression of covered responses and attempts. Exclude ambiguous
   worker bindings from the fallback. Only remaining timed client responses of the
   proven session qualify. Never add a second valuation of a response or a paid amount
   to its API equivalent.
5. Coalesce windows per delivery, then split time at each start and end. Within each interval, order
   distinct active deliveries by window start, then by ASCII delivery ID. Divide the
   interval equally in integer nanoseconds, giving one extra nanosecond to each of the
   first deliveries until the remainder is exhausted. Assign the entire response to the
   slice containing its timestamp. This preserves one owner per response, its token
   counts, price bounds and team fact. Equal time can yield unequal spend. If late evidence
   contradicts an already bound team fact, retain the team journal's conflict handling.
6. Leave all uncovered usage in `figures.unattributed` beside both cost figures. Disclose
   the count of unassigned responses as an attribution gap, including missing times.
   An absent price or role amount stays unknown. Keep the delivery predicate, failed
   attempts and both existing denominators unchanged.

The default report format `temrax-observation-report/4` adds architect and worker amounts and shares
beside review in JSON and Markdown. Use the existing upper-cost share in parts per million.
Worker costs come from routed work and author responses bound to delivery work windows.
Keep QA and other roles separate. Preserve the format 2 and 3 projections through
`--report-version`, including their Markdown and the process sections of version 3.
The local report is an output projection. No new report reader, team ref format or
measurement line is needed.

## Accounting example

In one session, A covers seconds [0, 8) and B covers [4, 12). Their overlap splits at
second 6. Responses at seconds 2, 5, 6, 10 and 12 cost USD 1, 2, 4, 8 and 16 respectively.
A receives USD 3 and B receives USD 12. USD 16 remains unattributed. With one successful
delivery and no other costs the full cost per success is USD 15. Reversing input order
or replaying the same records leaves all figures unchanged.
