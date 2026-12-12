# Comparing deliveries around a process change

Report version 3 shows which deliveries surround a change and how their measurements
compare (REQ-OBS-015). A window describes observations. It cannot establish that a change
caused a difference or decide whether a control should run.

## Where the boundaries come from

Use the same first-parent history and path groups as the delivery process view. Compare
each landing with its **immediate first parent**, including when the preceding commit
did not name a delivery. Use the fingerprints from `readProcessState` and its batched
history equivalent. Apply `changedGroups` to adjacent states. An unchanged tree contributes
nothing. If a merge updates both the pin and the configuration, record one change with
both groups. Deleting the last file of a group counts. An unavailable parent gives no
comparison with an imaginary empty tree.

Record the change through the filtered inbox. Its source and full commit ID determine
its event ID. Recollecting the same merge, even at a new observation time, adds no
second record. Keep just the commit, time and changed group names (`rules`, `pin`,
`configuration`, `tooling`). Keep file names, subjects and file contents out of the journal.
Report a failed history read as missing evidence and continue collecting other sources.

A caller can set a boundary independently of a merge with
`temrax observe emit --kind mark --name trial-start`. The name is an identifier. The
operation takes the usual `--at` and stream options. The name and canonical occurrence
time identify the mark within the stream. The ordinary collector picks it up. The
command needs no Git query and accepts no free text.

The [event contract](observation-contracts.md#observer-event-version-2) already represents
the start of an interval. Use a dedicated source for each kind of boundary and one
`time_span` start per boundary. The span identifies the commit or mark. The phase encodes
the sorted group set or the fixed mark phase. These starts have no delivery, role or
cut. They contribute neither work time nor open delivery spans. Read only the defined
source, shape and identifiers from the selected stream. A delivery phase with a similar
name cannot create a boundary. Apply the journal's duplicate and conflict rules first.

## Which deliveries count

Use one row per unambiguous landing in the process view. The Git size measures files
and changed lines. The S, M and L classes in the [measurement line](../../.github/pull_request_template.md)
describe planned packages. There is no threshold that maps one to the other. Allow the
caller to supply that class explicitly through `observe emit` for a delivery. Ignore L
and disclose missing or conflicting classes. Keep the Git counts alongside the class.

For a change, take the nearest five S or M deliveries on each side in first-parent order.
Exclude the changing merge itself. For a mark use the landing times strictly before and
after its occurrence. A tie with the mark supplies neither side. Break ties between
deliveries by first-parent order. Show the selected identifiers and count on each side.
Never reach further back or ahead to replace a missing measurement.

Flag a change as `overlapped` if another change within the selected range, including
either outer landing, shares any of its groups. Check even changes on deliveries outside
the size selection. A mark has no path group. Overlap leaves the figures visible.

## Reading the comparison

For each side show the median observed cost in USD, working seconds from start to
merge, seconds from ready for review to merge, review rounds and review's share of
time. Use the process view's two owner-wait-adjusted intervals. Unknown waiting leaves
the adjusted time unknown. Use the report's upper cost figures, labelled as such,
and time shares in parts per million. Keep money in integer nano-USD through ordering.

Each figure counts its own exclusions. With fewer than three deliveries on a side,
show `too few` and no medians on that side. The same minimum applies independently
to each figure's known observations. For four values average the middle two. A known
zero participates. If the **after** median from ready to merge exceeds 1,800 seconds,
show the [30-minute hint](../architecture/adr/0016-self-hosting-and-stages.md).
Equality and an unknown median give no hint.

Build JSON and Markdown from one comparison using the same journal, Git facts,
attribution, catalog and report time as the process view. Rendering needs no new Git
or platform reads. Keep version 2 output, the measurement line and delivery judgements
unchanged. Check replay with fixed inputs, a repeat collection followed by another
merge, same-group and unrelated changes, and hand-calculated windows on both sides of
the sample and time thresholds.
