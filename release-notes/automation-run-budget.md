# Give each run of an Automation a spending limit

Set `run_budget_micro_usd` on an Automation to limit what one run may spend on models, in millionths of a US dollar. The limit covers the run's `model`, `consolidate` and `decide` steps, the Sessions its `agent` and `batch` steps start, their subagents, and the runs it starts. Once the run has spent it, the next model request is refused with `budget_reached`, and no further Session is opened. Requests already sent finish and still count.

An Automation without the field has no such limit, as before. Send `null` in an update to remove it.

The run object gains a `run_budget_spend` table (migration 9).

Config changes: none
