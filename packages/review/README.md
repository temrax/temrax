# @temrax/review

Independent review assignment and verdict recording for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/review` chooses eligible reviewer profiles according to a repository's family policy (by default selecting a model family different from the authors), stores immutable verdict and role-result records, plans follow-up delta rounds and renders English or German review reports.

## Key exports

- `assignReview(input, config)` and `checkUsedProfile(assigned, result)`: select eligible model profiles (`other-family`, `other-model`, or `any`) from the base configuration and verify fallback chains.
- `writeVerdict`, `readVerdicts`, `writeRoleResult`, `readRoleResults` and `verdictValidity`: record and validate review verdicts and QA/role results bound to the base, candidate, view, diff, authors, role and round.
- `planRound`, `roundBudget`, `correctedUnits`, `verdictOutcome`, `readProfileStanding`, `recordReasons`, `domainAnswer` and `renderReport`: determine the next review round, check round budgets and render pull-request reports.

How it works inside: [`docs/packages/review.md`](https://github.com/temrax/temrax/blob/main/docs/packages/review.md).

Documentation: [Review assignment](https://github.com/temrax/temrax/blob/main/docs/design/review-assignment.md) · [Verdict records](https://github.com/temrax/temrax/blob/main/docs/design/verdict-record.md) · [Review command](https://github.com/temrax/temrax/blob/main/docs/design/review-command.md) · License: Apache-2.0.
