# Observer: inbox, journal, storage and privacy filter

`@temrax/observer` records observation events locally (REQ-OBS-002, REQ-OBS-006, REQ-OBS-007, REQ-OBS-009, claim 20). It depends on `@temrax/schema` and `@temrax/core` only (dependency table row 10) and on Node's file system, crypto and child-process modules; it opens no network connection. Every record passes `parseObserverEvent` or `parseJournalEntry` of `@temrax/schema/observer-event` before it is written. Telemetry adapters, valuation, analysis, the report and `temrax observe` are other packages; they call this one.

## Namespace layout

Everything lives below the namespace that `observationNamespace(settings)` of `@temrax/core/observation` declares, one place per stream (`operational`, `evaluation`):

- files below `<repository root>/.temrax/<namespace>/<stream>/`: `inbox/` (one file per emitted event), `collector.lock/` (the collector's lock), `retired-locks/` (stale locks taken over), `journal.jsonl` (the `file` destination);
- the ref `refs/temrax/<namespace>/<stream>/journal` (the `git-ref` destination).

The first write creates `<repository root>/.temrax/<namespace>/.gitignore` with the single pattern `*`, so observation files never enter a commit by accident. Every folder level below the root must be a real folder: a link or junction anywhere in the namespace fails the operation, so no write can leave the namespace.

## Inbox: `createInbox({ root, settings }).emit(candidate)`

`emit` filters the candidate (below), validates it with `parseObserverEvent`, and writes it as one file of its own in the inbox of the event's stream: first under a temporary name starting with a dot, then by one rename to `<16-digit milliseconds>-<process id>-<6-digit counter>-<16 hex digits>.json`. The file holds exactly one line and a line feed. `emit` takes no lock, starts no process and awaits nothing; it returns at once with `{ status: 'written' }`, `{ status: 'refused', reason }` (the filter's refusal) or `{ status: 'failed' }` (anything else, such as a missing root or an unwritable folder). It never throws. `root` is the absolute path of the repository root; `settings` are `namespace`, `freeText` and `paths` of the observation settings.

## Privacy filter: `filterEvent(candidate, { freeText, paths })`

The event schema has no field for a prompt, an answer, a path or a transcript, and refuses any field it does not name. The filter treats the places where private data can still arrive, in this order:

1. **Copy.** The candidate is copied through JSON; the caller's object is never changed. A value that is not a JSON object is refused (`not_an_object`; a value JSON cannot represent: `invalid_document`).
2. **Session.** A `context.session` that is not already 64 lowercase hex digits is replaced by its pseudonym: SHA-256 of `temrax-observer:session:v1`, a line feed and the raw value. The same raw value always gives the same pseudonym; the raw value is never written.
3. **Free-text gate.** Free text is admitted only when `freeText` is exactly `true`. Otherwise any `payload.note` is removed and the record is kept.
4. **Note filter** (free text admitted). A note that is empty, longer than 4096 characters, or holds a control character, line feed or line or paragraph separator is removed. A note with an extended secret shape is removed whole: an assignment to a secret-named key (`password`, `passwd`, `passphrase`, `secret`, `token`, `api key`, `access key`, `private key`, `client secret`, `credential`, `auth`, `authorization`, `cookie`, `session key`, with `:` or `=`), a JSON Web Token, a `-----BEGIN … -----` block, common vendor token prefixes, a location with credentials or a query string, or a mail address. Then every path in the note is replaced: a location with a scheme (`scheme://…`), a drive path (`X:\…` or `X:/…`), a network share (`\\…`), a home path (`~/…`) and a rooted path (`/…`) after the start, a space or one of ``" ' ` ( [ { < = , ; :``. A path continues across a space while the next word holds a separator and does not start a path of its own; trailing punctuation is not part of it. With `paths: 'pseudonymize'` (the default, and anything other than exactly `'shorten'`) a path becomes `path-` and 12 hex digits of its pseudonym; with `'shorten'` it becomes `…/` and its last segment (`…` when there is none). Identifiers of the UUID form become `id-` and 12 hex digits of their pseudonym. After that, a remaining run of 32 or more letters, digits, `+`, `/`, `_`, `=` or `-` that mixes letters and digits, a remaining drive or share start, or a note longer than 256 characters removes the note. A note that needed no change is kept as written.
5. **Validation.** The result is serialized and read with `parseObserverEvent(line, { freeText })`. If the reader refuses it with `secret_value` while a note is present, the note is removed and the record is read again. Any other refusal refuses the record with the reader's code; nothing is written.

The outcome is `{ status: 'kept', line, event, changes }`, where `line` is exactly the text the reader accepted and `changes` names what happened to the session (`absent`, `kept`, `pseudonymized`) and the note (`absent`, `kept`, `rewritten`, `dropped_free_text`, `dropped_secret`, `dropped_shape`) and how many paths and identifiers were replaced; or `{ status: 'refused', reason }`. With `shorten`, the last segment of a path stays visible by definition; `pseudonymize` keeps nothing of it.

## Journal

One line per entry, each a journal entry of `@temrax/schema/observer-event`: `schemaVersion` 1, `sequence` from 0 without gaps, `recordedAt`, `previous` (SHA-256 of the previous entry's exact line, `null` at sequence 0) and the `event`. `readJournal(destination, { freeText })` reads every line with `parseJournalEntry` (notes admitted unless `freeText` is `false`) and returns the accepted `entries`, the `tip` (sequence and line hash of the last accepted entry), `invalid` (lines that are not valid entries: excluded and disclosed) and `outOfChain` (valid entries whose sequence or `previous` does not continue the tip, and every entry after the first of them). An `outOfChain` above zero means the journal was rewritten or reordered; the collector then appends nothing. `journalLines(tip, events, recordedAt, freeText)` builds the lines that continue a tip, each checked with `parseJournalEntry` first.

## Destinations

Both implement `ObservationDestination` of `@temrax/core/observation` (`kind`, `namespace`, `append(line)`, `lines()`) plus `stream`, `resume()` and `appendAll(lines)`. A write is a compare-and-swap: `appendAll` continues the state that the last complete `lines()` read or the last append left and refuses with `DestinationConflict`, writing nothing, when the destination moved in between or was not read. There is no update and no delete. `openDestination(layout, kind)` returns the one the settings name; `streamLayout(root, settings, stream)` gives the layout.

- **`file`** appends to `journal.jsonl`, opened for appending only, never truncated, synced after each append. `resume()` ends an interrupted write (a last line without a line feed) with one line feed; the fragment is then read as an invalid line, or as an entry if it was complete.
- **`git-ref`** asks Git. Each append writes one blob with the appended lines (`entries.jsonl`), one tree holding only that blob and one commit whose parent is the previous tip, with `hash-object -w`, `mktree` and `commit-tree --no-gpg-sign` under a fixed invented identity, then moves the ref with `update-ref --stdin` (`create` when there is no ref, otherwise `update` with the old value). Reading lists the ref with `for-each-ref`, requires a linear history from the root commit (`rev-list --parents`; otherwise `DestinationBroken`) and reads each commit's `entries.jsonl` with `cat-file --batch`; a commit without it counts as one invalid line. Git runs only these subcommands (`gitSubcommands`), with `protocol.allow=never`, without user or system configuration, replace objects or lazy fetching, and never touches a branch, `HEAD`, the index or the working tree.

## Collector: `collect({ root, settings, stream, destination, clock?, staleLockAfterMs? })`

The collector is the journal's named owner. It takes `collector.lock` without waiting: a live owner gives `busy`, an unreadable owner `lock_unreadable`; an owner whose process is gone or whose lock is older than `staleLockAfterMs` (10 minutes) is retired to `retired-locks/<its token>` and the result says `recovered`. Under the lock it calls `resume()`, reads the journal, reads the inbox files in name order and for each file:

- reads it only if it is a regular file of at most 256 KiB holding one line of valid UTF-8;
- reads it with `parseObserverEvent` (notes admitted), then passes it through the filter with the current settings, and requires the collector's stream;
- leaves out an event whose `eventId` the journal or this run already holds with the same content apart from `observedAt` (a duplicate), and refuses one with other content;
- discloses every refused file once as a `gap` event (dimension `source`, adapter `observer-inbox`, reason `unknown_format_version` for a newer version, else `invalid_record`, `records` 1) whose `eventId` derives from the file name and content, so a second run never writes it twice.

It then appends all entries in one `appendAll`, retrying up to three times after a `DestinationConflict` by reading again, and only after the append removes the files it consumed. A file of an unknown newer version stays in the inbox. Temporary inbox files older than an hour are removed. The result reports `status` (`collected`, `busy`, `lock_unreadable`, `lock_lost`, `journal_broken`, `conflict`, `failed`), `appended`, `duplicates`, `refused`, `pending`, `invalidLines`, `torn` and `recovered`.

**Resumption.** A crash leaves either the inbox files or the journal entries, never neither. Before the append nothing is lost; between the append and the removal the next run finds the events in the journal and removes the files without a second entry; a torn last line is ended by `resume()`; Git objects of an append whose ref move never happened stay unreachable and the next run appends from the actual tip.

## Threat model

In scope: a prompt, an answer, free text that is switched off, a full path or a raw session identifier in a written record; a secret in any field; a record rewritten, reordered or truncated; a write outside the namespace or into a branch, `HEAD`, the index or the working tree; a lost concurrent append on `git-ref`; delivery that waits or fails because of the observer; anything sent over the network; resumption that duplicates or drops records; an invalid or unknown-version record written. Out of scope: analysis and report, adapters, the team ref, a hostile local user with write access to the repository, performance beyond the tests.

## Acceptance map

| Requirement or claim          | Evidence                                                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claim 20, REQ-OBS-006, -009   | Canary case pairs for free text, path and session identifier: excluded data absent from every written byte, allowed fields kept; secret shapes; an independently written oracle |
| REQ-OBS-002                   | Inbox without waiting (a broken inbox and a held lock do not stop the emitter); append-only journal with chain checks; resumption after each crash point                        |
| REQ-OBS-007 (file, git-ref)   | The same collector cases on both destinations; compare-and-swap; no branch, `HEAD`, index or working-tree change; Git subcommand allow-list                                     |
| Claim 8 at the write boundary | An invalid record and an unknown version are refused at the emitter and disclosed at the collector; the valid twin is written                                                   |
