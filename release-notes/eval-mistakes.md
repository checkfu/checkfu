# Evals refuse mistakes before they cost anything

- An eval set with an `exact_match` or `contains` grader needs the expected text of every case. Creating or updating one without it now answers 400 and names the case. Before, such a case failed in every run, and an empty expected text passed `contains` for any reply.
- `POST /v1/eval_runs` answers the error when no case can start, such as a missing environment (404) or a paused workspace (409). Before, it answered 201 with a completed run in which every case had failed.
- Comparing two runs counts only the cases both ran, so a run of a newer set version no longer wins for having more cases.
- A run is stored before its cases are sent. When the Worker stops in between, the next read of the run sends the cases that are left. Before, the cases ran and were paid for, but the run was lost.
- Listing the runs of a set that does not exist answers 404.

Breaking: `POST /v1/eval_sets` and `POST /v1/eval_sets/{id}` answer 400 for an `exact_match` or `contains` grader when a case has no `expected` text. Give every case one, or use another grader. Sets that are already stored keep running.

Config changes: none.
