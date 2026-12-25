# Hold every question to the decision model to the workspace's budgets

- An eval's `rubric` question, a `decide` step in a workflow preview and a replayed example in decision calibration now each count as one model request in workspace usage, by the tokens they read. `POST /v1/decisions` and workflow runs already did. Usage recorded by v0.0.9 and earlier leaves these three out.
- While a blocking budget is spent, none of them is asked. An eval run stays `running`, asks again by itself for up to an hour, and after that when it is read. A preview ends with `budget_reached`, and calibration answers `429`.
- A budget alert that cannot be sent no longer fails the question that raised it.

Config changes: none.
