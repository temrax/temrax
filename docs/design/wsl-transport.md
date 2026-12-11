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
- An end counts as confirmed only when the child closed its pipes without a forced end. A bridge
  that then answered a result settles with it. A bridge that answered an error settles as
  `WslAnswerError`: the request's own end is confirmed, and it has no result. For `run` the
  execution reads that as an unconfirmed end, since the run's own end inside the distribution is
  unproven. For `records` the model-evidence lookup reads it as no evidence.
- Error output, a frame of another request, a failing child, a close without an answer, or a result
  with a non-zero exit settle as an unconfirmed end.
- Once the request has settled, no listener of it stays on the child or its pipes; later errors go
  to a sink.
- The model-evidence lookup passes an unconfirmed end of its records request on. The job stops
  `end_unconfirmed` and keeps its checkout. When the job's own abort or deadline ended the lookup's
  wait first (M1.A1b), the job has already stopped with that cause, and the request's later end
  changes nothing.
