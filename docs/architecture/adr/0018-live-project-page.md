# 0018 Live project page

## Status

Accepted. On 2026-12-30 the owner approved a temporary local service for `temrax ui`.
Decision 1 changes only the port rule in [record 0009](0009-security-and-trust-boundaries.md),
decision 6. The other provisions of that record still apply.

## Context

A file can show the last complete figures without a connection. To keep the same tab up to date
as work continues, the browser needs a way to receive new figures from the running command.

## Decision

1. Only a person running `temrax ui` in a local interactive terminal may start a listener.
   Use one system-selected port on `127.0.0.1`. No other entry point opens a port. MCP still uses
   stdio and the supervisor still uses a local channel bound to the user.
2. Give only the tab opened by this command access to the report. An empty page contains no project
   data. Require a short-lived, single-use code to connect and a new access right for each start.
   Pass the browser a private HTML file that redirects to the service. For a snap browser, open
   a private copy with the same name in the browser's accessible folder. Keep the code out of
   program arguments, logs and output. Delete the file and any copy on exchange, after 30 seconds
   or on exit.
   Clear abandoned start files on the next launch. Keep the access right in the tab for reloads.
   Require it for reads as well. The page may contact only its own service. Other pages may
   neither embed the live page nor read its data.
3. Run in the foreground. Stop on Ctrl+C or terminal exit. Allow 15 seconds for a reload after
   the tab closes and 15 seconds to reconnect after the computer wakes. Stop after 90 seconds
   without contact. Close the listener and discard access when the tab expires. If there is no
   saved page, finish the first collection to return its path unless the user interrupts it.
4. Keep the file available without a service. `--file` opens the snapshot, `--no-open` writes it
   without opening it, and `TEMRAX_UI=file` selects file mode across calls. Agents, CI, SSH, WSL and
   sessions without a local interactive terminal or a usable browser get the file and a reason.
5. Watch for a commit, a delivery or a collection. Keep the initial report. On normal shutdown,
   save one more report if an automatic update succeeded. Keep journal and evidence writes unchanged.

## Consequences

Delivery, verification and observation still work without a service. A site that disallows
listeners can select file mode. The file works offline and contains no live access information.
A failed refresh leaves the last complete figures and their collection time intact. A disconnected
tab must tell the user that updates have stopped.
