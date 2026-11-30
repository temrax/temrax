# Clean code in Temrax

Short rules for source code and tests in this repository. Reviews ask whether a change follows
them. A lint rule is added only after the same finding comes back more than once.

## Names

- A name says what a thing is or does in the words of the domain. Avoid abbreviations, type
  prefixes and words that carry no meaning, such as `data`, `info` or `manager`.
- Functions are named for their effect (`mergePullRequest`), predicates as questions (`isMerged`).
- Constants replace unexplained literals; the name carries the reason for the value.

## Functions

- One function does one thing at one level of abstraction. If a part needs a comment to explain
  what it does, it becomes a function with that name.
- Prefer few parameters. Several related values travel as one object with a type; a boolean that
  switches behaviour means two functions.
- A function either answers a question or changes state, not both.
- Side effects are visible in the name or the signature; hidden writes to files, environment or
  global state are not allowed.

## Modules and types

- A module has one reason to change. It exposes a small surface and keeps the rest private.
- Types describe the states that can really occur; impossible states are not representable.
- Data that does not need to change is read-only. Pure helpers are preferred to shared mutable
  state.
- Dependencies point in the declared direction only; a package imports another package only through
  its public entry.

## Errors

- Fail early and loudly at the boundary where an input is wrong. Errors carry a structured reason a
  caller can act on, not only a message.
- Catch only what you can handle, in the smallest scope. Never swallow an error silently.
- Where safety is at stake, unknown or missing input closes the path instead of opening it.

## Tests

- A test documents one behaviour: arrange, act, assert, with a name that states the expectation.
- Tests are deterministic. Time, randomness, processes and the network enter through seams the test
  controls.
- Tests write only below their own temporary folder and never bind a fixed port.

## Comments

- Comments explain why, not what. Outdated comments are worse than none and are removed with the
  change that outdates them.
