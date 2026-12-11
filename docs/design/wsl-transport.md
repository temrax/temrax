# Ending a WSL request

A WSL request runs one operation through `wsl.exe` and the bridge script inside the distribution:
`run` starts a client under the native supervisor there; `records` reads the client's session
records for the model evidence. This note fixes how a request ends (M1.A1e).

## The bridge

- `records` reads asynchronously (`readRecords` in `packages/supervisor/src/wsl-records.ts`). The
  walk checks the cancel between entries and hands the signal into each file read, so a cancel frame
  is read during the walk and stops it at its next step. The bridge then answers an error.
- `run` passes the same signal to the native supervisor, as before.

## The request

`wslTransport` in `packages/supervisor/src/wsl.ts` holds one request over a started child.

- An abort of the job or the request's own limit (one hour) sends one cancel frame.
- When the child has not ended within the grace period (five seconds), it is ended. A forced end
  proves nothing about the bridge's own process inside the distribution, so the request settles as
  an unconfirmed end (`UnconfirmedEnd`). A job that waited on it stops `end_unconfirmed`, keeps its
  checkout, and starts no replacement (claim 9; REQ-SUP-002).
- When the child's pipes do not close after the forced end either, after a second wait (five
  seconds) the request releases them and lets the child go, so that no handle keeps the process
  alive after the job (REQ-PROD-001). The request settles as an unconfirmed end.
- Every timer and listener is cleared in every path: answered, cancelled, timed out, child exit.
  Nothing is sent or ended after the request has settled.
- An end counts as confirmed only when the child closed its pipes without a forced end and answered.
  A bridge that answers the cancel with an error (`records`) settles as an unconfirmed end too: the
  answer is no result, and the caller reads no records from it.
