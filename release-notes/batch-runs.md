# Run one prompt over a list of items with one request

`POST /v1/runs/batch` runs a prompt for each of up to 1,000 items, a few at a time, each in a Session of its own. It takes the Agent, the Environment, a prompt that names the item as `{{trigger.item}}`, and the items, which together take up to 64 KiB as JSON. `output_schema`, `concurrency`, `timeout`, `item_spend_limit_micro_usd` and `run_budget_micro_usd` are optional.

The answer is an automation run with one batch step named `batch`. `GET /v1/automation_runs/{id}/steps/batch/batch_items` gives the counts and each item's Session, output or error, while later items still run.

Batch steps of any automation gain two things:

- `output_schema` makes each item's output a checked JSON value. A reply that does not match is sent back once with the errors, and then the item fails.
- `POST /v1/automation_runs/{id}/rerun?items=failed` runs only the items that failed or never started in a run that has ended. That is a new run, with the full run budget again.

The run belongs to an automation that is made for the prompt, Agent version and settings, and that later requests with the same ones use again. It counts toward the workspace's limit of 100 automations, so put what changes between requests in the items, not in the prompt.

Config changes: none.
