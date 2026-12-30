# Glossary

Use the bold entries when writing requirements, architecture decisions and contracts. Code spans give the exact spellings used by the adapters and suite format. The tables at the end give the stored identifiers and their German display labels.

The nine bounded contexts are Evidence, Routing, Review, Merge governance, Observation, Delivery procedure, Execution, Evaluation and Pricing. Package planning is part of Delivery procedure.

## Evidence

- **base plan** — Checks selected from the changed files, base revision and project configuration before anyone decides which groups to run.
- **plan scaffold** — The groups, members and fixed obligations presented for a planning decision.
- **obligation** — One unit of verification work, identified by its members, runner, command and effective inputs and outputs.
- **fixed obligation** — An obligation that must stay in the plan when groups are selected.
- **verification plan** — Binds the checks to run to a particular candidate, base, scope and environment.
- **plan approval** — The recorded decision permitting execution of that verification plan.
- **verification run** — One execution of the approved verification plan.
- **step record** — The evidence for an individual step, including its result and the origin of that result.
- **receipt** — Records the completion of a freshly dispatched step. An interrupted dispatch has no receipt.
- **original result** — Evidence produced by actually executing the step.
- **evidence reuse** — Satisfying a step by referencing a qualifying original result.
- **green record** — Evidence that the required verification succeeded for the identified tree.
- **recheck** — Reconstructs the verification decision from its evidence, as in `--check`.
- **resumption** — Continues from a previous verification run and executes affected steps again.
- **aggregate run** — Checks accumulated merges since the previous marker.
- **marker** — Records how far aggregate verification has progressed.
- **known-failing list** — Steps with known failures, refreshed by aggregate verification. A listed step can still be required before merge.
- **environment profile** — Identifies the environment to which verification evidence is bound.
- **support tier** — The degree of support provided for a particular stack.
- **stack adapter** — Supplies the stack-specific parts of verification to the stack-independent core, such as layout and path classes, affected tests, runner qualification, commands, report parsers and case inventory.
- **runner plugin** — The plugin for one test runner, such as `runner-vitest` or `runner-playwright`. It owns the evidence specific to that runner.
- **runner qualification** — The check, per obligation, that its runner may supply the evidence. Image obligations need proven capture conditions and measurements need exclusive resources. Missing qualification blocks only that obligation.
- **case inventory** — The executable test cases that a stack adapter lists for verification. Every support tier supplies it.

## Routing

- **router request** — Asks the router to perform an operation under a specified profile and route.
- **operation** — The router dispatch kind. The values are `review`, `qa` and `role`.
- **route** — The permitted path for sending a request to a provider and charging for it.
- **attempt** — A single call on a route. In evaluation, count evaluation runs.
- **model fallback** — A further model profile from the same provider that may handle the request.
- **billing switch** — Moving the same profile between billing channels, for example from API credit to a subscription.
- **data release** — Defines what material may be sent to a provider for this request.
- **review view** — The material a reviewer can read after the data release has been applied.
- **omission** — Material withheld from the review view, accounted for in the routing record.
- **read profile** — Defines which resources a reviewer or client can read.
- **profile probe** — Exercises the configured profile to check its effective behavior. A failed probe with a report names its outcome class and a diagnostic in closed values; only a pass lets the client start.
- **launcher** — Starts the selected tool with the applicable profile and execution settings.
- **usage** — Measured consumption for a call, such as input and output tokens.
- **model profile** — A model paired with its reasoning effort.
- **permission profile** — The actions and resources available to a client.

## Review

- **review** — The assessment of a candidate through findings, rounds and a verdict. In router records, `review` is the operation that requests it.
- **candidate** — The revision being assessed, identified by the head commit.
- **base** — The revision against which the candidate is assessed.
- **author set** — The authors whose participation counts when checking reviewer independence.
- **model family** — The grouping used to compare an author with a prospective reviewer.
- **family policy** — The independence rule for the author set and the family assigned to a review role.
- **round** — One assessment in a sequence of reviews of the same work.
- **short check** — A follow-up that checks the disposition of earlier findings.
- **finding** — A specific issue the reviewer identifies in the candidate.
- **severity** — A finding's impact category, used to decide which findings need a fix.
- **verdict** — The reviewer's recorded conclusion on the candidate.
- **bound verdict** — A verdict tied to the repository, revisions, view, request, authors, role, profile and round it covers.
- **attestation** — A person's recorded statement tied to their GitHub account about the review and the material it covers (not cryptographically signed).
- **review brief** — The instructions that set the scope and questions for a reviewer.

## Merge governance

- **gate** — Evaluates the evidence and returns a merge decision for the candidate.
- **merge decision** — Whether the candidate may merge under the applicable rules.
- **required assignment** — A review, QA or role assignment for which the gate expects a result.
- **expected set** — The assignments and acceptances the gate derives from the contract head, configuration and diff before looking at results.
- **acceptance** — A decision by an authorized approver on the presented visual evidence or identified risk. In development, a package title referring to acceptance of a component calls for test-bench evidence that the component reached the stage `accepted`.
- **visual acceptance** — The approver's decision on the identified images of a new or changed surface.
- **risk acceptance** — The approver's decision to accept an identified risk.
- **approver** — An account authorized to give acceptance. The owner can hold this role.
- **surface image** — The digest of a surface's baseline at a commit. An acceptance holds the image it accepted; the gate compares it with the image at the merge commit.
- **decision record** — The gate's decision with its inputs, required set, disclosures and reasons. It holds no time, so a replay of the same inputs gives the same record.
- **merge commit** — The commit the gate judges a pull request at. With the local VCS adapter it is the head; with a platform's merge queue it is the merge of base and head, computed locally with a fixed identity and never pushed.
- **server gate** — The gate that judges the actual merge tree on the server.
- **required check** — A platform check that must succeed before the merge can proceed.
- **merge queue** — The platform path that prepares and checks a candidate together with earlier queued changes.
- **alternative merge path** — The supported route for checking the actual merge tree when the queue is unavailable.
- **effect level** — Project setting for an individual control. At `observing`, the control records what it would do. At `required`, its decision is binding.
- **control** — A check or enforcement mechanism applied by the project.

## Observation

- **event** — A report of something that happened, with the identifiers needed to attribute it.
- **operation event** — A fact reported with `observe emit` when the operation has no result file. It records an owner intervention by class and count (`intervention`), a classified amendment or late question (`amendment`), a delivery's origin (`delivery_cut`), or the start or end of a SPEC run (`spec_run`) or role's work or wait (`time_span`).
- **inbox** — Receives events before they are incorporated into the journal.
- **journal** — The ordered record from which observation reports can be rebuilt. It is the observer's persistent store: append-only, with no expiry and no pruning.
- **namespace** — Separates observation records belonging to different sources or projects.
- **delivery** — The observer groups the merge, verification, review and usage events for work on a delivery package. The package defines the work; its delivery is the unit of measurement.
- **verified outcome** — A landed change that meets every [Verified](delivery/criteria.md#what-verified-means) condition: at least one active named criterion proven on the delivered commit, no unreadable criterion line, every required check and review green (with every counted single-user review having read `--request-file`), and both local records written (dropped criteria, changed expectations, and file-line proofs stand in the same sentence as `Verified`).
- **cost per verified outcome** — The attributed cost divided by the count of verified outcomes (compared only among deliveries with the same kind of check).
- **cost per checked delivery** — The attributed cost divided by the count of deliveries satisfying the `checked` predicate (kept current in the v4 observer JSON report under `figures.costPerCheckedDelivery`).
- **measurement coverage** — The share of the relevant population for which the measurement is available.
- **gap** — An observation or measurement for which evidence is missing.
- **storage destination** — The configured place to which the observer writes its records.
- **allowlist** — Explicitly enumerates the values or fields that may be recorded or passed on.

## Delivery procedure

- **delivery package** — A unit of work that can be defined and shipped with its own evidence.
- **owner order** — The owner's instructions against which the work on a delivery package is judged.
- **contract** — The agreed scope and criteria for one delivery package.
- **contract head** — Structured contract fields consumed by the procedure, including scope declarations and risk tags.
- **test plan** — The QA engineer's list of a package's obligations, each with what protects it and an independently derived expected value with its source.
- **QA engineer** — The role that plans a package's tests before the build, with expected values derived independently of the implementation.
- **permanent test** — A test that protects a named contract against later changes.
- **one-time evidence** — A check that proves a delivery for acceptance and stays with its pull request, outside the permanent suite.
- **harm set** — What is irreversible or silently wrong in a project; changes there need a QA plan.
- **protective goal** — What a protective function must prevent. A QA plan for that function needs the goal stated.
- **package register** — Tracks delivery packages in the contract-based procedure. An architecture register records decisions. A requirements register records requirements. Only the package register uses the register states below.
- **claim** — The act of taking responsibility for a package by opening its draft pull request.
- **architect** — The role that defines and steers a package and delegates implementation.
- **implementer** — The role that builds the package against its order and criteria.
- **delivery run** — One execution of DEFINE or SHIP for a package.
- **turn** — One period of work by an agent before it yields control.
- **report** — A worker's account of the result, headed by a report state.
- **owner reservation** — A decision reserved for the owner.
- **amendment** — A material change to an existing contract, submitted for its own review.
- **rule pull request** — A pull request dedicated to a change in project rules.
- **budget** — The allowance for work or spending on an assignment.
- **procedure trial** — A time-limited evaluation of a proposed procedure change. In a trial extraction, the extraction itself is being rehearsed.
- **owner** — The person who gives the order and decides owner reservations.
- **GATE step** — The delivery procedure step at which the gate is consulted.
- **interface contract** — The behavior that callers and implementations of an interface agree to.
- **component** — A unit of product implementation with a defined responsibility and dependencies.
- **procedure package** — The distributable component containing the delivery procedure and its templates.
- **guarantee** — A promise the product makes to its users.
- **stage** — A component's position in Temrax's own development. The progression is `built`, `accepted`, `observing`, `required`. A component can also be `suspended`.
- **stage plan** — Records each component's stage and the date, evidence and decision for a change.
- **maturity** — The README's display of a component's development stage.
- **package status** — Status of a package in the [startup package list](delivery/packages.md), the frozen record of the packages up to 2026-12-10: `open`, `in_progress` or `delivered`. A later package has no row: the state of its pull request is its status, and its package ID is the first word of the pull request title, and so of its merge subject on `main`, where the observer reads the delivery from.
- **register state** — State in the contract-based register. Once packages follow DEFINE and SHIP, a clear proposal becomes `READY` when its contract lands on main. SHIP marks the package register row `DONE` in the delivery pull request, starting with its first commit.
- **report state** — The worker reports `finished`, `owner_needed` or `blocked` for its assignment, independently of either package life cycle.
- **initial setup** — The first delivery package establishing the repository scaffold and development workflow.

### Package planning

- **source order** — The original request from which SPEC derives the work, including any supplied outline.
- **order commitment** — One commitment already present in the source order. Suite target points use `order_commitment` for this category.
- **package cut** — The division of the source order into delivery packages. Its identifier belongs to the division as a whole.
- **cut sheet** — The document recording a package cut, its decisions and its package list.
- **package list** — The rows in a cut sheet identifying the packages and what each will deliver. Spell out the name in procedure text.
- **acceptance statement** — An early description of how a package could demonstrate its result. DEFINE writes the contract criteria. An approver gives acceptance.
- **prerequisite** — A result the dependent package needs from an earlier delivery package.
- **bounded context** — A model boundary within which terms and rules have consistent meanings. An unqualified context refers to one of Temrax's nine.
- **project bounded context** — The bounded context in the user's product being planned. During self-development it can be a Temrax context.
- **requirement group** — Related requirements that may span several bounded contexts or delivery packages.
- **requirements brief** — The description of the requirements being brought together for planning.
- **initial package cut** — The first division of a source order into packages.
- **revised package cut** — A revision of the package boundaries affected by new evidence.
- **package cut pull request** — Records the cut sheet and changes to register rows without contracts. It leaves `READY` and `DONE` rows alone.
- **context boundary** — Where one domain model and vocabulary give way to another.
- **decomposition** — Splitting a file or component into smaller parts.
- **first part** — The first increment delivered within a development roadmap phase.
- **milestone sequence** — The ordered milestones on the roadmap.
- **extraction** — Taking a copy from the selected source revision at the agreed cut-off.
- **milestone** — A roadmap delivery point. Write the word in procedure text. A project can choose its own identifiers.
- **SPEC** — The planning phase that proposes package boundaries. Suite tasks use `SPEC` as their task kind and report `cut_quality` against hidden target points.
- **DEFINE** — The procedure phase in which the architect settles the package contract and test plan. A `DEFINE` suite task is assessed through its paired `SHIP` task.
- **SHIP** — The procedure phase that implements a package against its contract and carries it through verification and merge. `temrax deliver` is the check at its end that decides whether it may land. In the suite, `SHIP` identifies the task with the independent oracle.
- **target point** — An independently identified expectation kept hidden when a SPEC task is given to the agent. Its category and basis let the evaluator assess the resulting package cut.
- **late boundary** — A division of work recognized late in the original delivery, assessed only when the earlier evidence could support it. Its suite category is `late_boundary`.
- **spec file** — A test file expressing expected behavior.
- **specification** — The definition of an external standard.
- **criterion** — A verifiable contract condition written in DEFINE.

## Execution

- **job** — A supervised unit of execution.
- **process tree** — The job process together with its descendants.
- **process identity** — The evidence used to recognize a particular process instance across observations or a supervisor restart.
- **confirmed end** — Evidence that the supervised job and its descendants have ended.
- **reap** — The operation that resolves or cleans up a previously supervised job after checking its identity and end state.
- **supervisor** — Starts and tracks jobs and establishes their end state.
- **job directory** — The folder in which the supervisor keeps the records of the jobs it starts there. It admits one active job at a time, and an unconfirmed end blocks the next. Its path on disk can contain `slots`, as in `state/slots/git`; it is no slot.
- **slot** — A unit of scheduling capacity acquired for a job: a load slot or the exclusive window. Only the slots context uses the word.
- **load slot** — One of the N slots that jobs can hold at the same time. A held load slot excludes the exclusive window.
- **exclusive window** — An interval reserved for work that must have a resource to itself. It excludes every load slot.
- **resource** — A named facility whose use the scheduler coordinates.

## Evaluation

- **suite** — A versioned collection of tasks for evaluating a setting.
- **synthetic suite** — The public suite: a small synthetic project on a second stack with three to five delivery packages. Public CI runs only this suite.
- **private suite** — The suite of private delivery packages kept on the host. Its results are disclosed only as numbers and verdicts.
- **task** — One evaluation input and its associated assessment. Suite task kinds are `DEFINE`, `SHIP` and `SPEC`.
- **initial state** — The starting snapshot supplied to the working agent as `initialState`.
- **reference** — A separately held reference for interpreting the task, kept outside the agent's input.
- **oracle** — An independent source of an expected result or a check against which an observed result is judged.
- **hidden oracle** — An oracle kept inaccessible to the working agent throughout the task.
- **oracle verdict** — The independent pass or fail judgment on the completed candidate. SPEC reports cut quality. DEFINE is assessed through its paired SHIP.
- **replay** — Re-executes a scenario with recorded agent answers and compares its outcome with an independently written expectation.
- **evaluation run** — One execution of a task under one setting at the test bench.
- **setting** — The configuration under evaluation, held fixed for a run.
- **case pair** — Two cases with independently specified outcomes that distinguish when a claim holds and when it fails.
- **claim under test** — The unit of evidence for a product guarantee in the claims table. The delivery procedure also uses the word claim for taking a package.
- **verification level** — The kind of evaluation evidence required for a claim, such as deterministic mechanics or a host probe.

## Pricing

- **price catalog** — The source of rates for valuing measured usage.
- **rate** — The applicable unit price for a model and class of consumption.
- **cache tier** — The usage category that selects a cache-specific rate.
- **long context** — The context-length category for which a different price may apply.
- **API-equivalent cost** — What measured usage would cost at the applicable API rates.
- **amount paid** — The actual charge under the billing channel used. Unknown for a subscription call, which may be included in the plan or billed as extra usage.

## State and verdict identifiers

Read each identifier in the field that owns it. For example, a pull request can be `ready` while its package is still `in_progress`. A register row reaches `READY` when its contract is on main.

### Package status

| Identifier    | German display | Meaning                                   |
| ------------- | -------------- | ----------------------------------------- |
| `open`        | offen          | The package has no draft claim.           |
| `in_progress` | in Arbeit      | A draft pull request claims this package. |
| `delivered`   | geliefert      | The delivery pull request has merged.     |

### Register state

| Identifier | German display | Meaning                                                                                                                                                                      |
| ---------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROPOSED` | vorgeschlagen  | A package cut identifies this row. It has no contract and no outstanding blocker.                                                                                            |
| `BLOCKED`  | blockiert      | A prerequisite, owner decision or blocking finding is outstanding. Record the reason. On resolution, return to PROPOSED without a contract or READY with a contract on main. |
| `DROPPED`  | verworfen      | A split replaces the row with linked children and redirects dependencies, or the owner removes it.                                                                           |
| `READY`    | bereit         | The contract is on main and there is no outstanding blocker. SHIP can take the package.                                                                                      |
| `DONE`     | erledigt       | SHIP records delivery in its pull request. Resetting this state requires the owner's decision.                                                                               |

### Component stage and project effect level

| Identifier  | German display | Meaning                                                                                                                                                                                     |
| ----------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `built`     | gebaut         | Stage. The component has been implemented.                                                                                                                                                  |
| `accepted`  | abgenommen     | Stage. The component's claims have supporting evidence from the test bench.                                                                                                                 |
| `observing` | mitlaufend     | Stage: the component runs on Temrax pull requests and its results are recorded alongside the existing procedure. Effect level: the project records a control’s result without enforcing it. |
| `required`  | Pflicht        | Stage: Temrax relies on the component in its own development workflow. Effect level: the project enforces the control’s result.                                                             |
| `suspended` | ausgesetzt     | Stage. Use of the component in development has been suspended.                                                                                                                              |

### Report state

| Identifier     | German display | Meaning                                                                                                          |
| -------------- | -------------- | ---------------------------------------------------------------------------------------------------------------- |
| `finished`     | fertig         | The worker has completed its assignment.                                                                         |
| `owner_needed` | Owner nötig    | The worker needs a decision or action from the owner.                                                            |
| `blocked`      | blockiert      | The worker cannot proceed. In a mechanics replay the same identifier denotes a refusal with a structured reason. |

### Verification, execution and observation

| Identifier                  | German display              | Meaning                                                                                                                                                                                                                                                                                       |
| --------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uncovered`                 | nicht abgedeckt             | A deviation falls outside the bound verification plan and prevents the run from starting.                                                                                                                                                                                                     |
| `UNKNOWN`                   | unbekannt                   | Selection could not determine the affected scope. Apply the configured broad check or block.                                                                                                                                                                                                  |
| `last_green`                | zuletzt grün                | The aggregate-run marker identifies the last successful check.                                                                                                                                                                                                                                |
| `qualified`                 | qualifiziert                | The environment or client surface passed its applicable probe.                                                                                                                                                                                                                                |
| `Verified`                  | geprüft (mit Beleg)         | Landed change meeting all [Verified](delivery/criteria.md#what-verified-means) conditions (active criteria proven, required checks and single-user `--request-file` reviews green, both local records written; drops, changed expectations, and file-line proofs stand in the same sentence). |
| `Checks passed, proof open` | Prüfungen grün, Beleg offen | Required checks passed on a landed change, but proof is incomplete (no criterion named, one open, a single-user review without `--request-file`, or proof not stored/bound to the landing).                                                                                                   |
| `Not verified`              | nicht geprüft               | A reported criterion value differed, or a required check or review failed or is missing.                                                                                                                                                                                                      |
| `checked`                   | geprüft                     | Observer v4 report state: everything the project required was green (current for all checked deliveries; distinct from user-facing `Verified`).                                                                                                                                               |
| `unconfirmed`               | unbestätigt                 | The supervisor lacks evidence that the job has ended.                                                                                                                                                                                                                                         |

### Review, gate and oracle verdicts

| Identifier         | German display         | Meaning                                                                                                    |
| ------------------ | ---------------------- | ---------------------------------------------------------------------------------------------------------- |
| `APPROVE`          | freigegeben            | The reviewer approves the assessed candidate.                                                              |
| `REQUEST_CHANGES`  | Änderungen angefordert | The reviewer requests changes to the assessed candidate.                                                   |
| `would_merge`      | würde mergen           | An observing gate records that the candidate would be allowed to merge.                                    |
| `would_block`      | würde sperren          | An observing gate records that the candidate would be blocked.                                             |
| `evidence_pending` | Nachweis ausstehend    | The preliminary judgement found nothing that stops the delivery; the queue run's evidence is outstanding.  |
| `stopped`          | gestoppt               | The preliminary judgement found a reason that stops the delivery before the queue run.                     |
| `passed`           | bestanden              | The independent oracle's check succeeded. The CI adapter also uses this identifier for a successful check. |
| `failed`           | fehlgeschlagen         | The independent oracle's check failed. The CI adapter also uses this identifier for a failed check.        |

### Finding severities, read profiles and disclosures

| Identifier               | German display                  | Meaning                                                                                   |
| ------------------------ | ------------------------------- | ----------------------------------------------------------------------------------------- |
| `blocker`                | Blocker                         | A finding that stops the change; fixed before the next round.                             |
| `major`                  | schwerwiegend                   | A serious finding; fixed before the next round by default.                                |
| `minor`                  | geringfügig                     | A small finding; listed, and fixed only where `review.fixLevels` names it.                |
| `strict`                 | strikt                          | The reviewer could read only the bound view.                                              |
| `non-strict`             | nicht strikt                    | The reviewer ran under its client's own read-only mode.                                   |
| `non-strict-read-review` | Review mit nicht striktem Lesen | A non-strict review the repository allowed explicitly; the weaker guarantee is disclosed. |
| `same-family-review`     | Review derselben Familie        | A first review by a model of the authors' family under the explicit single-family mode.   |

### Adapter states

| Identifier | German display | Meaning                                                              |
| ---------- | -------------- | -------------------------------------------------------------------- |
| `draft`    | Entwurf        | The pull request is claimed and still in draft.                      |
| `ready`    | bereit         | The pull request has left draft.                                     |
| `merged`   | gemergt        | The pull request was merged. Mechanics replay uses the same outcome. |
| `pending`  | ausstehend     | The CI result is outstanding.                                        |
| `disabled` | deaktiviert    | The CI adapter is switched off.                                      |
