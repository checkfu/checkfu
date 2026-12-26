# A workflow's budget holds every turn its runs start in a subagent

A workflow's `run_budget_micro_usd` holds every turn its runs start in a subagent, also a second message. Work a person starts afterwards is not held by it: once a run has ended, a new turn in its Session, and the subagents that turn starts, spend outside the run's budget. Workspace budgets still count them.

While the run goes on, every turn of its Sessions and their subagents counts, whoever started it.

Config changes: none
