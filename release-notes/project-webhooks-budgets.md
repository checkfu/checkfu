# Declare webhooks and budgets in project files

`checkfu apply` and `checkfu export` now cover webhooks (`webhooks/`) and budgets (`budgets/`). A webhook's `filters.agent_ids` and `filters.automation_ids`, and a budget's `scope_resource_id`, take a path to the agent's or automation's file or its ID. Before, a project could not declare either, so they were made in code or by hand.

- Apply never prints a webhook's signing secret. It prints the `checkfu webhooks rotate-secret` command that shows one.
- What a budget counts (`scope_kind`, `scope_resource_id`, `metric` and `window_kind`) is set when it is created. Apply refuses a change to one, because a new budget starts its count again.
- `--prune` archives a budget and deletes a webhook whose file is gone.
- Export leaves out budgets that cover one Session. A paused webhook or budget is exported without its pause.

Breaking: `checkfu apply .` now reads files under folders named `webhooks` and `budgets`, and files whose names start with `webhook-` or `budget-`. Rename a file of yours that is something else.

Config changes: none.
