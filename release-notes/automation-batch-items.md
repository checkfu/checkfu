# A batch step's items can be read while it runs

`GET /v1/automation_runs/{automation_run_id}/steps/{node}/batch_items` lists a batch step's items in item order, 50 to a page by default. Each item shows its Session, plus its reply once done or its error once failed. `status` keeps only running, done or failed items, and `visit` picks a visit of the step other than the newest. The answer's `summary` counts started, running, done and failed items, so partial results can be read while later items still run. The CLI command is `automation-runs batch-items`, and the MCP tool is `automationRuns_batchItems`.

Config changes: none.
