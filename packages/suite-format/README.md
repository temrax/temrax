# Suite format

The trusted runner calls `validateTask(agentJson, assessmentJson)` with two JSON strings stored separately. It gets `{ agent, assessment }` or a `FormatRefusal` with a stable `reason`. Only serialize `agent` into the working agent's context. Keep the assessment, reference, oracle and expected values outside its snapshot. Authors supply opaque identifiers and a solution-free snapshot and prompt. The validator performs no I/O.

The package exports the [version 1 JSON Schema](./task-v1.schema.json). Its root describes the in-memory pair. The agent and runner documents have separate properties in that schema. Pair identities must match. A DEFINE contains a distinct SHIP pair in its assessment. The runner hands out the nested agent document when SHIP starts.

For M0.6, use a SHIP assessment with `oracle.mode` set to `mechanics`. Keep recorded answers as replay inputs. Write `oracle.basis` and `oracle.expected` from the order before replay, independently of the recording, reference and candidate. Compare the observed outcome and, for a block, the exact reason. A quality SHIP identifies an independently authored check. SPEC carries hidden target points and reports only `cut_quality`.

A shape or meaning change needs a new integer version and explicit reader support. The reader parses both strings, checks versions agent-first (also within DEFINE), validates shapes, then checks pair identities. Refusals are `invalid_document`, `unsupported_version` and `identity_mismatch`. Calibration, execution and access control belong to the runner.
