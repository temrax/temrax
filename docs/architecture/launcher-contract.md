# Launcher and execution contract

M1.14 implements REQ-ROUTER-014, REQ-ROUTER-017 and REQ-CLIENT-008. It extends
existing Windows jobs and Linux subreapers; it does not replace their end proof.

- `native` binds a `ProcessLauncher` to the platform supervisor and one persistent
  job directory of the supervisor (option `slot`; no slot of the slots package).
  Start, cancellation and observation belong to the supervisor. The router
  contains no process-creation API. A deadline or abort requests cancellation and
  waits for the supervisor's terminal evidence. Unknown end has a distinct dispatch cause, forbids restore and further attempts,
  and keeps replacement blocked. All native writers for a workplace share its job directory;
  WSL is read-only in this package. Launcher capability is derived from an opaque
  supervisor-issued handle; an arbitrary function carries no confirmed-end capability. A root exit or pipe EOF alone is insufficient.
- `Command` accepts an explicit environment and UTF-8 standard input. Values travel
  through inherited environment and pipes, never argv or persisted command text.
  Request identity stores a digest of the command, including environment and input.
  A streamed-output mode keeps stdout and stderr separate and off disk; helpers
  still drain both pipes before their existing containment proof can confirm end.
  The caller declares credential values with `sensitiveValues`; the CLI provider includes
  its key. The receiving supervisor buffers and redacts these values before
  returning output. Exceptions contain fixed codes, never raw OS command errors.
  Client pipe loss does not create an end proof; the keeper drains or discards and
  preserves cancellation/deadline behavior. Legacy file-output calls remain supported only without explicit environment or input;
  these fields require streaming or are refused before reservation.
- `wsl` uses an explicit distribution, Linux Node executable and installed supervisor
  bridge. The Windows supervisor owns `wsl.exe --distribution ... --exec ...`; the
  bridge accepts structured requests on stdin and starts the workload through the
  Linux supervisor. Cancellation is a protocol message, not killing `wsl.exe`.
  Transport loss is unconfirmed and leaves the persistent Linux job directory occupied until
  its ordinary supervisor evidence permits replacement. A bounded bridge deadline
  also requests cancellation. The channel uses bounded length-prefixed JSON frames bound to one request UUID.
  Workload stdout/stderr are separate base64 fields, never protocol text. A terminal
  frame includes the Linux ticket (`slot`, the job directory; generation; token) and terminal state;
  unframed bytes, mismatched identity, duplicate terminal frames or transport failure
  are unconfirmed. Only that validated Linux terminal response permits success.
  Windows interop must already be disabled in the distribution; the existing check
  remains mandatory. No launcher changes host settings. WSL evidence runs in a
  dedicated, already configured WSL2 distribution, including Windows-exec refusal.
- Paths use the core lossless text contract. WSL commands use Linux absolute paths;
  a separate supervisor operation translates Windows paths using `wslpath` and
  verifies a reverse conversion before use. The caller supplies the resulting cwd
  and permission paths before constructing provider arguments: never string-rewrite
  embedded TOML or guess drive mounts. No filesystem view or profile-probe bypass
  is introduced. CLI invocation remains behind the existing caller's probe gate.
- Each provider declares read/write access, work location, provider-session kind
  and confirmed-end capability. Dispatch checks each selected adapter before an
  attempt, including billing switches and fallbacks; QA requires write and confirmed
  end. API read-only adapters declare no local process end capability.
- Each launcher binds `modelEvidence(thread)` to its explicit Codex home, also set
  in the child's environment. Read only matching session JSONL records, require
  matching session identity and consistent turn model/effort evidence, and refuse
  missing, malformed or conflicting evidence. WSL reads inside that same distribution.

In scope: process creation outside supervision; false end; writing without confirmed
end; WSL descendants starting uncontained Windows processes; environment key values
in job files, logs or errors; lossy Windows/WSL cwd conversion; wrong session location
or identity producing false model evidence. Out of scope (minor at most): deliberate
workload attacks or escape, privilege separation, containers, multi-user hosts.

Evidence pairs cover native Windows/Linux and WSL grandchild/orphan cancellation,
replacement refusal/permission, adapter QA admission, secret canaries (including split
output chunks), session location and path fidelity. Changes to helper pipe handling
and end/abort files require the scoped protective second review and an independent
OS-observed counter-test, including a deliberately false end proof.
