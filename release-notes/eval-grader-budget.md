# Hold an eval's rubric questions to the workspace's budgets

- A `rubric` grader's question now counts as one model request in workspace usage, by the tokens it reads, as `POST /v1/decisions` and a workflow's `decide` step do.
- While a blocking budget is spent, no question is asked. The eval run stays `running`, asks again by itself for up to an hour, and after that when it is read.

Config changes: none.
