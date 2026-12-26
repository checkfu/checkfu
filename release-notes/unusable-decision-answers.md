# A decision model answer that cannot be used is counted

When the decision model answers but its answer does not fit the question, is over 512 KB or is not UTF-8 text, the question now counts as one model request in the workspace's usage and budgets, by the tokens the answer reports. This holds for `decide` nodes, outcome checks, `POST /v1/decisions`, previews, calibration and `rubric` graders. As with every question to the decision model, its cost is `0` and it is not counted in `unpriced_requests`.

With a saved credential, an answer over 512 KB is no longer asked for again: the question ends with `judgment_failed` after one request instead of three.

Config changes: none
