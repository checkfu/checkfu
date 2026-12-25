# A batch run ends as succeeded once its items are worked through

A run started with `POST /v1/runs/batch` now ends with the status `succeeded` when every item has an outcome, and so does its `rerun?items=failed`. Items that failed do not change that: `summary` in `GET /v1/automation_runs/{id}/steps/batch/batch_items` says how many did. A run whose batch step itself fails, for example because its list does not render, ends as `failed`, as before.

The same holds for any workflow whose path stops after a `batch` step's `out` exit, and for an inline branch or a child run that ends there.

Breaking: these runs ended as `skipped` and sent the event `automation_run.skipped`. They now end as `succeeded` and send `automation_run.succeeded`. Before the upgrade, change code that waits for `skipped` after a batch, subscribe webhooks that listen for `automation_run.skipped` to `automation_run.succeeded`, change workflows that compare the status of a branch or child run that ends on a batch step with `skipped`, and check Automations that start on `automation_run.succeeded`, because a batch run now starts them too. Runs that ended before the upgrade keep the status `skipped`.

Config changes: none.
