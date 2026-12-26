# An eval case says why it waits for its grade

- A case that no grader could answer yet has a `waiting_reason` in `GET /v1/eval_runs/{id}`, for example that the decision model could not be reached, that a budget is spent or that the workspace is paused. It is left out once the case is graded.
- A reader without `sessions:write` also learns from `waiting_reason` that a case is still to be sent or graded, and what makes that happen.
- When the decision model refuses the key of a `rubric` grader, or the deployment's key is missing, the case waits and the run stays `running`. Until now the case failed. Repair the key: the run asks again by itself for up to an hour after its last case settles, and after that when the run is read with `sessions:write`. To give the run up, delete its eval set, which deletes all of the set's runs.
- When the grader's saved credential was deleted, the case still fails, and the grade now says so. Name another credential in the grader and start a new run.
- Grades that are already stored stay as they are.
- After a rollback to v0.0.9 a waiting case can still be read, without its reason. That version fails a case whose key is refused.

Config changes: none.
