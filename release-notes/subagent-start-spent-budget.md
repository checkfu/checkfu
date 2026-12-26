# A subagent does not start once the workflow's budget is spent

When the `run_budget_micro_usd` a session works under is spent, `subagent_start` answers at once that the run's budget is spent, and no subagent is created. The same holds when the budget cannot be read or counts a request with no known maximum cost.

Config changes: none
