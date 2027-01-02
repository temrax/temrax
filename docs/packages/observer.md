For contributors and integrators reading `@temrax/observer` internals. Most users install [`temrax`](../../packages/cli/README.md).

# Observer: inbox, journal, storage and privacy filter

`@temrax/observer` records observation events locally (REQ-OBS-002, REQ-OBS-006, REQ-OBS-007, REQ-OBS-009, claim 20), analyses them (REQ-OBS-003, REQ-OBS-004, REQ-OBS-011, REQ-SPEC-013, and the share of cost and time the requirements register asks for per delivery) and reports them per stream (REQ-OBS-012). It depends on `@temrax/schema`, `@temrax/core` and `@temrax/pricing` only (dependency table row 10) and on Node's file system, crypto and child-process modules; it opens no network connection. Every record passes `parseObserverEvent` or `parseJournalEntry` of `@temrax/schema/observer-event` before it is written. It also builds and writes the observation report; telemetry adapters, valuation and `temrax observe` are other packages.

## Namespace layout

Everything lives below the namespace that `observationNamespace(settings)` of `@temrax/core/observation` declares, one place per stream (`operational`, `evaluation`):

- files below `<repository root>/.temrax/<namespace>/<stream>/`: `inbox/` (one file per emitted event), `collector.lock/` (the collector's lock), `retired-locks/` (stale locks taken over), `journal/` (the segments of the `file` destination);
- the ref `refs/temrax/<namespace>/<stream>/journal` (the `git-ref` destination).

The first write creates `<repository root>/.temrax/<namespace>/.gitignore` with the single pattern `*`, so observation files never enter a commit by accident. Every folder level below the root must be a real folder: a link or junction anywhere in the namespace fails the operation, so no write can leave the namespace.

## Inbox: `createInbox({ root, settings }).emit(candidate)`

`emit` filters the candidate (below), validates it with `parseObserverEvent`, and writes it as one file of its own in the inbox of the event's stream: first under a temporary name starting with a dot, then by one rename to `<16-digit milliseconds>-<process id>-<6-digit counter>-<16 hex digits>.json`. The file holds exactly one line and a line feed. `emit` takes no lock, starts no process and awaits nothing; it returns at once with `{ status: 'written' }`, `{ status: 'refused', reason }` (the filter's refusal) or `{ status: 'failed' }` (anything else, such as a missing root or an unwritable folder). It never throws. `root` is the absolute path of the repository root; `settings` are `namespace`, `freeText` and `paths` of the observation settings.

## Privacy filter: `filterEvent(candidate, { freeText, paths })`

The event schema has no field for a prompt, an answer, a path or a transcript, and refuses any field it does not name. The filter treats the places where private data can still arrive, in this order:

1. **Copy.** The candidate is copied through JSON; the caller's object is never changed. A value that is not a JSON object is refused (`not_an_object`; a value JSON cannot represent: `invalid_document`).
2. **Session.** A candidate's `context.session` is always the client's raw identifier, whatever its shape, and is replaced by its pseudonym: SHA-256 of `temrax-observer:session:v1`, a line feed and the raw value. The same raw value always gives the same pseudonym; the raw value is never written. `filterStored(event, settings)` is the collector's second pass over a record the emitter already filtered: the same steps, except that the session pseudonym stays as it is.
3. **Secrets outside the note.** A string anywhere in `context` or `payload` other than the note that holds one of the extended secret shapes listed in step 5 (a JSON Web Token or a vendor token prefix can pass the identifier pattern) refuses the record with `secret_value`: outside the note no value can be dropped without changing the record.
4. **Identifiers.** Every substring of the UUID form (8-4-4-4-12 hex digits, whatever surrounds it) in a string of `context` or `payload` other than the note becomes `id-` and the first 12 hex digits of its pseudonym, so a client's session or thread identifier in `context.run` or `payload.span` is never written raw.
5. **Free-text gate.** Free text is admitted only when `freeText` is exactly `true`. Otherwise any `payload.note` is removed and the record is kept.
6. **Note filter** (free text admitted). A note that is empty, longer than 4096 characters, or holds a control character, line feed or line or paragraph separator is removed. A note with an extended secret shape is removed whole: an assignment to a secret-named key (`password`, `passwd`, `passphrase`, `secret`, `token`, `api key`, `access key`, `private key`, `client secret`, `credential`, `auth`, `authorization`, `cookie`, `session key`; the two-word names also with `_`, `-` or no separator; then `:` or `=`), a JSON Web Token, a `-----BEGIN … -----` block, common vendor token prefixes, a location with credentials or a query string, or a mail address. Then every path in the note is replaced: a location with a scheme (`scheme://…`), a drive path (`X:\…` or `X:/…`), a network share (`\\…`), a home path (`~/…`) and a rooted path (`/…`) at the start or after any character that is not a letter or digit of any script (so after a space of any kind, punctuation, a dash or an underscore; after a letter or digit the slash is a separator inside a word, as in `either/or`); right after the ellipsis `…` only when more than one segment follows, so a shortened path is never shortened again. A path continues across a space while the next word holds a separator and does not start a path of its own; trailing punctuation is not part of it. With `paths: 'pseudonymize'` (the default, and anything other than exactly `'shorten'`) a path becomes `path-` and 12 hex digits of its pseudonym; with `'shorten'` it becomes `…/` and its last segment (`…` when there is none). Identifiers of the UUID form become `id-` and 12 hex digits of their pseudonym. After that, the note is removed when it still holds a run of 32 or more letters, digits, `+`, `/`, `_`, `=` or `-` that mixes letters and digits, any backslash, a drive start, a word (between spaces) with two or more slashes, or more than 256 characters. This last check has no exemption by context: whatever the recognition missed, a path-like word drops the note; the recognition only decides whether a path is replaced and the note kept. A note that needed no change is kept as written; filtering a filtered record changes nothing.
7. **Validation.** The result is serialized and read with `parseObserverEvent(line, { freeText })`. If the reader refuses it with `secret_value` while a note is present, the note is removed and the record is read again. Any other refusal refuses the record with the reader's code; nothing is written.

The outcome is `{ status: 'kept', line, event, changes }`, where `line` is exactly the text the reader accepted and `changes` names what happened to the session (`absent`, `kept`, `pseudonymized`) and the note (`absent`, `kept`, `rewritten`, `dropped_free_text`, `dropped_secret`, `dropped_shape`) and how many paths and identifiers were replaced; or `{ status: 'refused', reason }`. With `shorten`, the last segment of a path stays visible by definition; `pseudonymize` keeps nothing of it.

## Journal

One line per entry, each a journal entry of `@temrax/schema/observer-event`: `schemaVersion` 1, `sequence` from 0 without gaps, `recordedAt`, `previous` (SHA-256 of the previous entry's exact line, `null` at sequence 0) and the `event`. `readJournal(destination, { freeText })` reads every line with `parseJournalEntry` (notes admitted unless `freeText` is `false`) and returns the accepted `entries`, the `tip` (sequence and line hash of the last accepted entry), `invalid` (lines that are not valid entries: excluded and disclosed) and `outOfChain` (valid entries whose sequence or `previous` does not continue the tip, and every entry after the first of them). An `outOfChain` above zero means the journal was rewritten or reordered; the collector then appends nothing. `journalLines(tip, events, recordedAt, freeText)` builds the lines that continue a tip, each checked with `parseJournalEntry` first.

## Destinations

Both implement `ObservationDestination` of `@temrax/core/observation` (`kind`, `namespace`, `append(line)`, `lines()`) plus `stream`, `resume()` and `appendAll(lines)`. A write is a compare-and-swap: `appendAll` continues the state that the last complete `lines()` read or the last append left and refuses with `DestinationConflict`, writing nothing, when the destination moved in between or was not read. Before writing anything it reads every line with `parseJournalEntry` and requires the destination's stream and that the lines of the append continue each other; otherwise it refuses with `JournalLineRefused` and writes nothing. There is no update and no delete. `openDestination(layout, kind)` returns the one the settings name; `streamLayout(root, settings, stream)` gives the layout.

- **`file`** keeps the journal as segment files `journal/<16-digit index>.jsonl`, one per append, numbered from 0 without gaps. An append writes its lines to a temporary file (`.<32 hex digits>.tmp`), syncs it and publishes it under the next index with a hard link, which the operating system refuses when that index exists: the compare-and-swap and the write are one operation, so a writer that read an older state, paused or lost its lock can never publish at a place another writer took, and a published segment is always complete. Segments are never changed or removed. A gap in the numbering is `DestinationBroken`; a last line without a line feed (never written by a destination) counts as one invalid line. `resume()` removes temporary files older than an hour. The file system must support hard links.
- **`git-ref`** asks Git. Each append writes one blob with the appended lines (`entries.jsonl`), one tree holding only that blob and one commit whose parent is the previous tip, with `hash-object -w`, `mktree` and `commit-tree --no-gpg-sign` under a fixed invented identity, then moves the ref with `update-ref --no-deref --stdin` (`create` when there is no ref, otherwise `update` with the old value). Reading lists the ref with `for-each-ref` and refuses a symbolic ref (`DestinationBroken`), requires a linear history from the root commit (`rev-list --parents`; otherwise `DestinationBroken`) and reads each commit's `entries.jsonl` with `cat-file --batch`; a commit without it counts as one invalid line. Git runs only these subcommands (`gitSubcommands`), with `protocol.allow=never`, a hooks path that never exists (so no repository hook, such as `reference-transaction`, runs), without user or system configuration, replace objects or lazy fetching, and never touches a branch, `HEAD`, the index or the working tree.

## Known events: `leaveOutKnown(events, { root, settings, stream, destination, observedAt, seen })`

A collection reads every source again, and the journal holds almost all of it already. This function compares the events of one run with the journal before they go into the inbox and gives back `rest`, the ones that have to go there, in the same order, and `known`, the number of the others. It leaves an event out only when the collector would append nothing for it: the journal holds its `eventId` with the same content by the collector's own comparison, the filter would neither change nor refuse it, no other event of this run and no file in the inbox has its id, and the collector forms nothing from it. In every other case, and always when the journal cannot be read or continued, the event goes the whole way. So the journal has the same lines as without this function. It writes no event and takes no lock. `seen` takes the entries it validated; given to `collect`, only lines that are not in it are validated again.

## Collector: `collect({ root, settings, stream, destination, clock?, staleLockAfterMs?, seen? })`

The collector is the journal's named owner. It takes `collector.lock` without waiting: a live owner gives `busy`, an unreadable owner `lock_unreadable`; an owner whose process is gone or whose lock is older than `staleLockAfterMs` (10 minutes) is retired to `retired-locks/<its token>` and the result says `recovered`. Every folder it uses, `retired-locks/` included, passes the namespace's real-path check first; a link there makes the run `failed` before the lock is touched. Under the lock it calls `resume()`, reads the journal, reads the inbox files in name order and for each file:

- reads it only if it is a regular file of at most 256 KiB holding one line of valid UTF-8;
- reads it with `parseObserverEvent` (notes admitted), then passes it through the filter with the current settings, and requires the collector's stream;
- leaves out an event whose `eventId` the journal or this run already holds with the same content apart from `observedAt` and the version attributes (a duplicate), and refuses one with other content, so the older reading stands;
- discloses every refused file once as a `gap` event (dimension `source`, adapter `observer-inbox`, reason `unknown_format_version` for a newer version, else `invalid_record`, `records` 1) whose `eventId` derives from the file name and content, so a second run never writes it twice. For an event refused because its `eventId` names other content, the gap's `eventId` derives from that `eventId` and the digest of the compared content instead: every run writes its inbox files anew, and the same refusal is disclosed once however many runs follow.

**Versions are attributes.** The version attributes are the event's `schemaVersion`, `source.adapterVersion` and `source.formatVersion`. They never decide whether two events with one `eventId` are the same, and the event id leaves them out as well (`@temrax/telemetry`). So a source read again under a newer adapter, another format version or another client version is the same event: a duplicate, nothing appended and nothing disclosed, and the journal keeps the attributes of its first reading. The compared content is written with every object's keys in sorted order, so the order of a reading's fields never counts, and a reading matches a journal entry in the form it was stored in or in the form the current settings keep of it, so a note dropped because free text was switched off since does not count either. The filter is never applied a second time to the stored form alone, because a second pass can rewrite an identifier again. The journal is append-only, so a new adapter reading that changes an old record's content beyond those attributes never replaces the older reading: it reaches old records only through a rebuild into a fresh root, which reads every source with one code state.

It then appends all entries in one `appendAll`, retrying up to three times after a `DestinationConflict` by reading again, and only after the append removes the files it consumed. A file of an unknown newer version stays in the inbox. Temporary inbox files older than an hour are removed. The result reports `status` (`collected`, `busy`, `lock_unreadable`, `lock_lost`, `journal_broken`, `conflict`, `failed`), `appended`, `duplicates`, `refused` (of these `olderReadingKept`: an `eventId` with other content, the older reading kept), `pending`, `invalidLines`, `torn` and `recovered`.

**Resumption.** A crash leaves either the inbox files or the journal entries, never neither. Before the append nothing is lost; between the append and the removal the next run finds the events in the journal and removes the files without a second entry; a segment or a ref move happens whole or not at all; Git objects of an append whose ref move never happened stay unreachable and the next run appends from the actual tip.

## Threat model

In scope: a prompt, an answer, free text that is switched off, a full path or a raw session identifier in a written record; a secret in any field; a record rewritten, reordered or truncated; a write outside the namespace or into a branch, `HEAD`, the index or the working tree; a lost concurrent append on `git-ref`; delivery that waits or fails because of the observer; anything sent over the network; resumption that duplicates or drops records; an invalid or unknown-version record written. Out of scope: analysis and report, adapters, the team ref, a hostile local user with write access to the repository, performance beyond the tests.

## Acceptance map

| Requirement or claim          | Evidence                                                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claim 20, REQ-OBS-006, -009   | Canary case pairs for free text, path and session identifier: excluded data absent from every written byte, allowed fields kept; secret shapes; an independently written oracle |
| REQ-OBS-002                   | Inbox without waiting (a broken inbox and a held lock do not stop the emitter); append-only journal with chain checks; resumption after each crash point                        |
| REQ-OBS-007 (file, git-ref)   | The same collector cases on both destinations; compare-and-swap; no branch, `HEAD`, index or working-tree change; Git subcommand allow-list                                     |
| Claim 8 at the write boundary | An invalid record and an unknown version are refused at the emitter and disclosed at the collector; the valid twin is written                                                   |
| Claim 13, REQ-OBS-002         | A record read again under a newer adapter or another format version is a duplicate on every run; one with a changed value is refused and disclosed once over three runs         |

## Deliveries, work windows, process state, predicates and analysis

These parts read local sources only: Git, the journal and the price catalog of `@temrax/pricing`.
Git runs only the read-only forms of `gitReadForms` (`log`, `for-each-ref`, `worktree list`,
`symbolic-ref --quiet HEAD`, `ls-tree`), each with an argv built from checked parts,
without user or system configuration, replace objects, lazy fetch or any transport.

### Deliveries: `readDeliveryMerges(repository, { main, idPattern })`

A delivery is a merge on the main line (`main`, a full ref name) whose subject ends in
` (#<number>)` and whose first word (the text before the first space) is an event identifier that
`idPattern` matches whole: that word is the delivery. Every first-parent commit is read; a merge
whose first word names no delivery is counted as `unregistered`; nothing is guessed.
`subjectDelivery(subject, idPattern)` gives the delivery one subject names, or `null`. A delivery
may have several merges (a package delivered in parts under one ID). With `idPattern: null` the
project sets no pattern, and a delivery is named by its pull request number.

`readMainLine(repository, settings, decisions)` also takes the gate's stored decisions
(`readDecisions`). A decision to merge makes a commit of the main line a merge of its pull request,
whatever the subject says, in two cases: the commit is the decided head (`temrax deliver` moved the
main line to it), or it holds the decided tree on the decided base. The merge then carries its
`decision`: base, head, the digest of the test result and the `level`, `tests` or `tests + review`
when the gate counted a required review. The commits a fast-forward brought below its head are parts
of it. A head is older than its merge, so `mergedAt` is the time the store took the decision. A
project with a pattern keeps the subject rule for every merge a subject names.

Pull request numbers can repeat after a move or fork. Without a pattern, the first landing a
decision identifies starts that number's delivery. Earlier landings stay unnamed. Later ones
belong to it but need their own decisions. With no match, landings share one delivery unless
all known landings were already on main at the decision base. Then none counts. Fetch the
newer landing first.

`titles()` needs the history, base and a readable subject. It uses the squash subject without
the number or the oldest non-merge subject brought in after the base. Only the first landing
with a leading plan ID can take its heading from `docs/plan/PLAN.md` or `docs/plan/M*.md` at
the observed tip of main. A package needs a unique heading and a checked `delivered` box.
Matching milestone headings in the plan and chapter agree. In doubt the page keeps the subject.
The text filter searches both the displayed title and the original subject. Both are limited
to 120 characters and never journaled.

### Work windows: `readWorkWindows(repository, { sessions, merges, main, observedAt, stream })`

`attributeUsage` of `@temrax/telemetry` gives a session's usage to the work unit of the one window
that holds its time. The windows come from Git's own records of commits, never from branch names (a
name can be deleted and reused; the commits a reflog records cannot):

- **Sessions in worktrees.** The caller names each client session (as its telemetry events name it
  in `context.session`), the folder it was started in and the time of its first record. A folder
  that is no worktree of the repository (`git worktree list`) gives no window (`unplaced`). `readWorktrees(repository)` lists the worktree folders as Git writes them (`worktree list
--porcelain -z`, so no folder name is quoted or split), and a caller can place its sessions by
  them.
- **Stretches.** A worktree's history is its `HEAD` reflog: every entry records the commit `HEAD`
  moved to; only the entries known to keep the line (a commit of any kind, a merge into it, a
  branch rename, a cherry-pick) extend a stretch, and every other entry (a checkout, a reset, a
  rebase, a pull, whose subject can also name a rebase's checkout, or one this list does not know)
  ends it and starts another. The oldest stretch starts at the oldest entry the reflog still holds; before it
  there is no record, so no stretch covers that time, and a worktree whose reflog holds nothing has
  no stretch.
- **Stretch to delivery.** A stretch delivered a merge when `HEAD` held, during it, a commit with the
  merge commit's tree that the main line does not hold: a squash merge of a head that contains the
  main line has exactly that head's tree. A stretch that held the merged heads of exactly one
  delivery maps to it; none (not merged yet, or the main line) or several give no window.
- **Window.** For each stretch of the session's worktree that maps to a delivery: from the later of
  the stretch's start and the session's first record to the stretch's end, open for the worktree's
  present stretch. The window is a pair of `time_span` edges (adapter `git-work-window`, phase
  `delivery`, activity `work`) with `context.delivery` and `context.session`; the span id is a
  SHA-256 over the session, a SHA-256 of the worktree folder and the stretch, so no folder, commit
  or branch name leaves.
- **Landing.** Every figure reads a window up to the last landing of its delivery at the latest
  (`endAtLanding`). Later usage in the same folder is unattributed. The journal keeps the window as
  it was collected, so the rule holds for what an earlier version collected as well. The landing is
  the time of the commit on the main line. A merge queue merges it some minutes later, and usage in
  between counts for no outcome. The times in the shared records of a team are not ended this way.
- **Queue.** With `--queue-runs` the queue's record of a landing names the head, so a stretch that
  held exactly this head binds although the main line moved before the landing.

**Landed heads:** a fast-forward or a merge commit leaves no commit off the main line, so these
stretches find none. `readLandedLines(repository, merges)` gives the pull request's own commits for
each merge with a decision, and the collector derives the windows of the sessions that made them:

- A session made the merge when it responded in a worktree whose `HEAD` held one of the commits
  before they landed. It must have responded while the worktree was on that line, or at most half an
  hour before the last commit. A later pull, or a branch from the merged commit, holds the commits
  only afterwards and binds nothing.
- An agent in the main folder can commit in a worktree of its own making. When no session is bound
  by the first rule, the one session that responded in the main folder in the half hour before the
  last commit, or from there to the merge, is bound. Two such sessions leave the usage unattributed.
- A session serves its merges one after the other: from its start, or its previous landing, to the
  next one. The last window stays open in the journal.

Limits: usage of a delivery not merged yet stays unattributed until its merge (a pull request's head
branch is GitHub's record, not a local one); a squash merge of a head that did not contain the main
line has another tree, and a merged head the worktree never held (committed elsewhere and never
pulled into it) gives no window; a worktree removed before the analysis gives none, and time before
the oldest reflog entry (for example a session's reading before its first branch rename, when the
worktree's creation was not logged) is in no window. Each limit leaves usage unattributed and
counted, never attributed by guess. One limit does not: work in a second worktree, while the session's
own records keep naming the first one, counts for the first one's delivery until that delivery lands.

`readCommitDeliveries(repository, { commits, merges, main })` binds commits by ancestry, never by
branch name, so a caller can set `context.delivery` on a review result through the commit it
reviewed: a commit binds to a delivery when it is that delivery's merged head or an ancestor of it (a
commit with the merge's tree, reachable from a branch that contains the commit, not held by the main
line). A commit the main line already holds is in every later branch and binds to none; so does an
unknown commit, one no branch contains, and one that leads to none or several deliveries.

**Decided heads:** `readDecisions(repository, read)` reads the local store of
gate decision records (`DECISION_STORE`, `refs/temrax/decisions`): every entry of its tip tree, a
blob named by the SHA-256 of its text, read by the exact reader the caller gives (`read`; the entry
layer gives the schema's governance reader, so the observer imports no governance module), which
returns the pull request and head the record names, and what a decision to merge counted, or `null`.
A record whose name is not its digest or that the reader refuses is counted (`refused`).
`readDecisionCommits(repository, { merges, main, decisions })` binds their commits. The head of a
pull request the main line merged without holding that head,
and every commit off the main line it holds, binds to that merge's delivery; a commit two
deliveries' heads hold binds to neither; no store binds nothing. Given as `decided`, the commits
bind a window's stretch (`readWorkWindows`) when no merge's tree names a commit it held, and a
reviewed commit (`readCommitDeliveries`) when no branch or tree binds it: the merge queue lands a
head on a moved base, and a branch is deleted after its merge. Git reads the store with three more
read-only forms (`record-store`: `ls-tree`; `record-blob`: `cat-file blob`; `record-additions`:
`log`, for the time the store took each record).

Every list these readers and the analysis take (sessions, merges, commits, deliveries, journal
lines, attributed items, expected sources, process paths) is read by one reader (`readList`): a real
array without holes whose every position passes its check.

### Process state: `readProcessState(repository, commit, groups)`, `changedGroups(before, after)`

Groups name the files that make the process (for example rules, roles, model choice, prices) as
repository paths (a file, or a folder with everything below). A group's fingerprint at a commit is
the SHA-256 over its files' `path NUL object id LF`, sorted by path; Git's object ids name the
content, so no file is read. A group without a file has no fingerprint (`null`). `changedGroups`
names the groups whose fingerprint differs.

### Predicates: `defaultPredicate`, `mergedWithRouterApprovalPredicate`, `predicateById(id)`

A predicate plug-in judges a delivery from its merges (Git) and the journal's events
(REQ-OBS-004); the configuration names it (`observation.predicate`).

- `default`: a known merge with the gate's decision on every merge of the delivery. The required gate
  decides to merge only when everything the project requires was green, so the delivery is checked at
  the `level` the decisions show. A merge queue's gate record for exactly the landed commit counts as
  such a decision (`withQueueDecisions`), also from an observing gate. It names no level unless an
  approving review is recorded. A stored decision identifies the verification it accepted by digest.
  A later run can test the same commit and files.

  Without a decision, the last verification before the second of the last merge must have passed,
  completed its plan and had a valid gate. A run without a time or in that same second cannot establish
  that it came first. A green run with this uncertainty cannot supply missing evidence. A failed or
  incomplete run could have come last and leaves the order unknown (`verification_order_unknown`).
  The delivery also needs at least one review assignment (`context.role`, operation `review`, excluding
  QA and role calls). The last outcome of each must be a finished approval without a blocker or major
  finding. When review times are missing the outcomes must agree, or the result is
  `review_order_unknown`.

- `merged-router-approval` (interim, for a project without its own verification and gate records):
  the gate's decision as above, or merged on the main line; required checks passed, because the main
  line's ruleset refuses a merge without them (the records cannot show a bypass or a ruleset change, a
  named limit); and at least one valid approval of the project's router bound to the delivery (`router-result`, operation
  `review`, finished, `approve`, no blocker or major). It judges per delivery: a delivery of several
  pull requests needs per-part bindings to be judged per part.

### Analysis: `analyze({ journalLines, attribution, deliveries, predicate, catalog, expectedSources })`

Every journal line is read with `parseJournalEntry`; a refused line is counted. An event repeated with
the same content (apart from `observedAt` and the version attributes) is read once
(`duplicateEvents`); an event id that names different content is left out with all its events
(`conflictingEventIds`). Each `usage` event is
valued once with `@temrax/pricing`: per response for `claude-transcript` and `codex-rollout`, per
attempt for `router-result` (`valueAttempt`, with the attempt's recorded API-equivalent amount found
through the adapter's event ids: SHA-256 of the adapter, the result's digest that its review outcome
names, the kind and the place `attempt-<n>` or `attempt-<n>-api-equivalent`). A usage's run is its
`context.run` or the run `attribution` gives it; per-response usage of a run supersedes the router
attempts of the same run, so the same work is never valued twice, and it takes their operation as
its part. Usage of another adapter is counted as `usageWithoutBasis`. A usage belongs to the delivery
its own context names or, for session usage, the delivery `attribution` gives; any other usage is
`unattributed` and stays beside both cost figures.

Per delivery: the judgement; the full cost (every valued usage, failed rounds and open deliveries
included) and its parts by router operation (`review`, `qa`; `verification` and `gate` have no cost
source and are `null`), with shares in parts per million of the upper amount; seconds by phase from
the delivery's closed spans (`delivery` is the work windows) and waiting seconds by reason, with
time shares of the phases `review`, `qa`, `verification` and `gate` over `delivery`; interventions by
class (`null` when none is recorded: unknown, not zero); coverage: whether each expected source (an
adapter id, lowercase words joined by hyphens) has an event of the delivery, the delivery's gap
events, the gap events that name only one of the delivery's sessions (every session an event the
delivery holds names, work windows included; such gaps are not given to it, but they mark it), the
adapters and gap events per run, and `complete` only without any missing source, gap event, session
gap event or valuation gap.

Two figures (REQ-OBS-011): **cost per checked delivery** divides the cost of the checked deliveries
that have a valued cost by their number (unchanged); **full cost per successful delivery** divides
the cost of every delivery by the number of checked ones. Without a checked delivery a figure has no
value, never zero.

### SPEC part (REQ-SPEC-013)

`analyze` also reads the SPEC events. A usage's cut is its `context.cut` or the cut its attribution
gives (`attribution` units may name `delivery`, `cut`, `role` and `run`).

- **Origin per delivery** from its `delivery_cut` events: `cut` with the cut id, `no_spec` when a
  record says so explicitly, `unknown` when no record exists (missing information never counts as
  no SPEC), `conflicting` when the records disagree.
- **Per cut** (`cuts`, one entry per cut any event names, in id order): SPEC runs from `spec_run`
  edges, paired in time order per `context.run` (closed runs and their seconds, open runs, edges
  without time, and unpaired edges: an end without an open run or a start while one is open); seconds of the cut's closed spans by `context.role` and without a role; every
  valued usage of the cut, once; amendments and late contract questions by class (`avoidable`,
  `unavoidable`, `unknown`); the deliveries whose origin names the cut; and coverage: the cut's gap
  events, the cut's role spans that are open (`openSpans`) and span edges without time
  (`untimedSpanEdges`), its span edges that cannot be paired (`unpairedSpanEdges`), and `complete`
  only with a closed run, no open run, open span, edge without time or unpaired edge, no gap event
  and no valuation gap.
- Per delivery, `coverage.gapEventIds` lists the ids of the gap events its `gapEvents` and
  `sessionGapEvents` count, so a sum over deliveries counts a gap of a shared session once.
- `missingCutRecords` counts the gap events that report a missing cut.
- `unlistedModels` counts, by model, the usage events of a model the price catalog does not list:
  the report names them as a gap and never guesses a price.

## Report: `buildReport`, `renderReport`, `writeReport`, `selectStream`

The default format is `temrax-observation-report/4`. Read `format` before interpreting a
report. `temrax observe --report-version 3` leaves out its timing details and keeps the delivery
process and comparisons in JSON and Markdown. For earlier readers use `--report-version 2` or
`reportVersion2(report)`. That projection omits both and keeps the original figures and measurement
line.

Reports use one stream's analysis and fixed English identifiers (record 0014 decision 11).
They contain measurements and identifiers, including fingerprints. A run is named
`run-<12 hex digits>` from its digest. Paths, session pseudonyms and free text stay out.

### Process and comparisons in version 3

[`deliveries[].process`](../design/observation-contracts.md#delivery-process-in-report-version-3)
shows roles as run, review rounds and findings, interventions, amendments, seconds by
phase and wait reason, measured CI, start and ready times to merge with and without
owner waiting, Git size and process fingerprints at start and merge. `gaps` explains
missing measurements. `sizeClass` is the declared package size. File and line counts
never establish this class.

The GitHub timeline source omits the pull request body. Use the declared size from its
measurement line. A mark can name any instant independently of a merge. For example,
with the observation repository and root configured, run

```text
temrax observe emit --kind size --delivery TOY.1 --size M
temrax observe emit --kind mark --name trial-start --at 2030-01-02T08:00:00Z
temrax observe
```

The collector keeps one change per first-parent landing that changes `rules`, `pin`,
`configuration` or `tooling`. [`processComparisons`](../design/process-comparisons.md)
counts landed deliveries with absent or conflicting declarations in `classUnknown`,
class L in `large` and changes outside the available history in `unplacedChanges`.
Each entry of `windows` identifies a change or mark in `boundary`. Its `before` and
`after` sides list up to five S or M deliveries each, their `count` and `tooFew`.
Another change sharing a group in the window sets `overlapped`.

Each side gives a `median` and the number `excluded` for each of `costUpperUsd`
(upper USD amount), `workingSeconds` and `readySeconds` (both excluding owner waits),
`reviewRounds` and `reviewSharePpm` (review's share of time in parts per million).
Fewer than three known observations give a null median. `aboveTarget` is a hint when
the after median of `readySeconds` exceeds 1,800 seconds. It stays null when the median
is unknown. Comparisons never affect a delivery judgement.

### Common report fields

`measurementLine(report, delivery)` gives one delivery's measurement line (REQ-OBS-019): its state
and reasons, cost and review cost in the report's money form with state, method, valued count and
gaps, the work-window time or `unknown, open n`, the coverage, and the report time; figures, states
and identifiers only (claim 20), `null` for a delivery the report does not hold. A caller produces it
only when the project asks for it; nothing is sent from here.

`selectStream(journalLines, stream)` keeps the lines of one stream and counts the others: an
evaluation run never reaches the operational report, nor the reverse (REQ-OBS-012). A refused line
is kept for the analysis, which counts it.

`buildReport` first reads its whole input exactly into a frozen snapshot (`report-input.ts`) and then reads only the snapshot: the outer input a plain record of exactly its members, the journal lines a plain list of strings (the price catalog is the analysis's input only, never the report's); every count of the analysis and the run a safe integer of at least 0, every identifier, adapter id, state, reason and gap key one its pattern or list allows, every amount a `bigint` or `null`, every list a real array without holes, every record exactly its members; anything else is a `TypeError` and no report is built.

Every amount is an `AmountView`: `state` (`known` valued without gap, `partial` valued with gaps
beside it, `unknown` nothing valued), `method` (`exact`, `interval`, `upper` or `null`), `minUsd`
and `maxUsd` as decimal USD with nine places (`null` when unknown; `minUsd` also `null` for an
upper bound), `valued`, the valuation `gaps` by reason and `longContextPossible`. An unknown amount
is `null`, never zero.

| Section      | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `journal`    | lines read, `refusedLines`, `duplicateEvents`, `conflictingEventIds`, `otherStreamEntries`                                                                                                                                                                                                                                                                                                                                                                                                          |
| `run`        | what the run that wrote the report observed (or `null`): the collector's status and the inbox records whose id named other content, so that the older reading was kept (`olderReadingKept`, REQ-OBS-016), source files read and refused by adapter with the lines outside a structure reading and the member names that put them there (names, never values; `(other)` for a name of another form), sessions placed and unplaced, merges delivered and unregistered, `routerResultsAwaitingBinding` |
| `figures`    | `costPerCheckedDelivery` and `fullCostPerSuccessfulDelivery` (`state`, deliveries divided by, `perDelivery`, `total`, and `coverage`: the summed deliveries complete and incomplete, those whose cost is unknown (`costUnknown`), and their gap events, each counted once by its event id; `partial` when a valuation gap, an incomplete delivery or a delivery of unknown cost stands beside the figure); `unattributed` with the gap events that name no delivery; `supersededAttempts`           |
| `deliveries` | per delivery: `state` (`checked`, `not_checked`) with the predicate's reasons, `origin`, `cost`, cost by part and shares, seconds by phase, waiting by reason, open spans, time shares, `interventions` (`unknown` when none is recorded, else by class), coverage (expected sources, gap events, session gap events, per run)                                                                                                                                                                      |
| `spec`       | `cuts` (runs, role time, usage, amendments, deliveries, coverage) and `origins` (deliveries by `cut`, `no_spec`, `unknown`, `conflicting`)                                                                                                                                                                                                                                                                                                                                                          |
| `gaps`       | named gaps (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Named gaps, each with its records and, where it applies, its adapter or key:

| Gap id                                                 | Meaning                                                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `journal_lines_refused`, `conflicting_event_ids`       | journal lines the reader refused; event ids that name different content (left out whole)                           |
| `other_stream_entries`                                 | entries of the other stream, excluded                                                                              |
| `source_gap`                                           | a gap event of an adapter, by `dimension/reason`                                                                   |
| `probe_gate_cost`                                      | the router's probe gates, whose cost result version 1 does not record                                              |
| `valuation_gap`, `model_not_in_catalog`                | usage without amount by reason; usage of a model the price catalog does not list, by model (never a guessed price) |
| `usage_without_basis`                                  | usage of an adapter whose granularity the analysis does not know                                                   |
| `time_not_recorded`                                    | a part (`review`, `qa`, `verification`, `gate`) without any span of its phase: its time share is unknown           |
| `cost_not_recorded`                                    | `verification` and `gate`, which have no cost source                                                               |
| `interventions_not_recorded`                           | deliveries without any intervention record                                                                         |
| `origin_unknown`, `missing_cut`                        | deliveries without an origin record; gap events of a missing cut                                                   |
| `router_results_awaiting_binding`, `sessions_unplaced` | from the run: router results not journaled yet; client sessions not in a worktree of the repository                |
| `merges_unregistered`, `source_refused`                | from the run: merges whose subject names no delivery; source files refused before their adapter (link, bound)      |

`renderReport(report, levels)` gives English Markdown with every identifier in backticks. It names
the level of a delivery beside its state (`outcomeLevels(analysis)`), for which the closed JSON
format has no member. An exact amount stands in full, a range rounded outward to cents, an upper bound as `≤`, an unknown as `` `unknown` ``.
`outcomeLine(report, levels)` gives the one sentence `temrax observe` ends with: the cost per checked
delivery rounded outward to cents, the level and what is missing, or `unknown` with the reason.
`reportJson(report)` gives the JSON. `writeReport(root, settings, report, levels)` writes both as new
files, `<stream>/reports/<UTC time>.md` and `.json`, below the namespace; every folder level passes
the namespace's real-path check, so a link stops the write before any file, and an existing report
is never replaced. It returns the two places relative to the root.
