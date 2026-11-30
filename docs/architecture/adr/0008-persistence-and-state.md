# 0008 Persistence and state

## Status

The owner confirmed decision 9. Decisions 1–8 establish the persistence design.

## Context

The server must be able to reconstruct the basis for a team merge without requiring a separately operated service.

## Decision

1. State lives in the repository, refs, pull requests and CI results. The host is not the place of record.
2. Give each host-bound item a named owner, resumption path and replaceable destination. This includes slot locks, observer journal, plan approvals, step records, run state and job control.
3. Marker storage exposes `read` and `compareAndSet`. The default is a Git ref with configurable ref and field names.
4. Store the bound verification plan as a Git object. In both modes keep its approval under `git.approvalRef` so garbage collection cannot discard it as a loose blob. In team mode this is also the bound plan approval record. There is no `paths.approval` loose-blob path.
5. Evidence storage has an interface with local and CI artifact destinations.
6. The core owns the journal, receipt and validation of originals. Reuse a result only with matching tree, base, contract, tool, data and capture environment.
7. A review verdict and team plan approval are immutable, bound records. Store the verdict as a Git object under a ref. The gate reads the record itself, independent of editable comments.
8. The observer keeps an append-only journal and supports replaceable storage destinations (`file`, `git-ref` and later `http`).
9. The on-demand monitor keeps each job's state on disk and requires no permanent service.

## Consequences

Single-user operation keeps lock files, a local journal and a file-based register. One observer ref per person is proposed for teams. A server cannot verify host-only originals. Cross-host evidence reuse requires its own proof, and P4 requires new equivalence evidence. Validate each stored artifact on read.

Delivery packages choose ref and field names, platform storage defaults, retention and record formats. Team destinations for run state and job control and permissions to write check runs remain open.
