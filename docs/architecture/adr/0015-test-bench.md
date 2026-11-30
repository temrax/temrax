# 0015 Test bench and acceptance evidence

## Status

The owner confirmed decision 1 and decisions 10–16, with the sign rule in 14 still a proposal. Decisions 2–9 establish the evaluation design. The quality components follow version 1.

## Context

The bench must measure the consequences of changing models and roles independently and allow a task to be repeated under specified settings.

## Decision

1. Exercise Temrax on a dedicated test project simulating real use, with both synthetic and private project packages.
2. The test bench is a core part of Temrax and its first user. Starting does not require a second real project.
3. Provide `bench` for suite format, execution, hidden acceptance and comparison, together with `vcs-local`, `owner-sim`, recording and replay.
4. Mechanics tests replay recorded agent answers deterministically without model cost. Quality tests use real models on real tasks with repetitions and run only to inform a decision.
5. Keep the private suite of real project packages on the host. The public suite is a small synthetic project in another stack, serving as an example, the CI mechanics suite and evidence of multiple technologies.
6. Keep references, oracles and expected results outside agent access. Assess the unmodified candidate. Never copy reference tests over like-named candidate tests.
7. Accept every phase at the bench. Deliver the mechanics foundation (`vcs-local`, suite format and replay) immediately after the technology scaffold and before P1. Quality runs follow the procedure package.
8. Use Temrax's observer for measurement.
9. On shared resources, hold a compatible slot over the host slot API throughout the run. Use the exclusive window for measurements.
10. Provide evidence per claim. Each claim identifies its verification level, oracle and first phase requiring acceptance. For a protective claim supply a case pair with an expected block reason and a permitted twin. Keep the claims table alongside the code.
11. An oracle must be independent of the subject, its predecessor and any recording. Recordings supply inputs. Write each expected state by hand. Calibrate a task oracle to pass the reference and fail both the initial state and a faulty variant. For a decision-bearing task also require a pass on a behaviorally equivalent variant.
12. Add host environment qualification and observation in use to mechanics and quality. Quality evaluation covers a single role on frozen inputs through its production path, and a full run.
13. Bench success means a passing independent acceptance. The observer's `checked` state does not establish success. An aborted run yields no protection verdict. Report full cost per successful delivery including all failed attempts alongside cost per checked delivery. Evaluate a run only if every predeclared measurement source reported usage.
14. Before the first run, record one decision metric, a protection limit and a total cap on a comparison sheet. The proposed sign rule uses two runs per task and requires agreement on five of five or seven of eight tasks. Reuse a baseline only with identical inputs. The choice of sign rule remains open. The existing decision rule requires a difference greater than the variation within a setting.
15. From P1, make time, randomness, process, network and model replaceable wherever replay requires it. Bench runs write to their own observer namespace.
16. A phase is `accepted` when its claims have evidence, the adopted suite passes, a file records the evidence and identifies the environment, and no model judgment substitutes for any condition. Each experiment establishes its own effect. Version 1 acceptance does not establish effect.

## Consequences

Router replays start in P1. Mechanics covers three team cases with and without a queue. Tier-three impact selection needs a named failing test for a seeded defect. Old-plan comparisons check regressions. Exercise the second stack in a real run. In P5, perform an end-to-end synthetic task on a named surface of each client starting with SPEC. The estimates are USD 25–50 per client plus USD 2–10 for SPEC, and USD 50–150 API-equivalent before version 1 for route probes and the two end-to-end runs. Quality comparisons require an estimated 20–50 running hours per decision plus model usage, with an owner-approved budget.

Private tasks with oracles, simulation beyond fixed owner responses and comparison analysis follow version 1. Only the private suite supports claims about unseen tasks. SPEC reports cut quality against hidden target points. Assess DEFINE with its paired SHIP. P2 needs full cost, expected measurement sources, and counts and classes of owner interventions.

Selection and release of five private tasks, budgets, simulated responses, the cost predicate, calibration and the proposed minimum of eight packages need further work. Small expected effects may be tried in use with a trial sheet, observer measurement and a way back. This exception excludes protective functions. For SPEC's required objective, run a preliminary private probe, then a trial in Temrax development with a predefined metric and trial sheet.
