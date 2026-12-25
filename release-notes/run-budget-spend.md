# See what an Automation run has spent of its budget

Reading one run of an Automation with a `run_budget_micro_usd` now returns `budget`: the limit the run started with (`limit_micro_usd`), what the run has spent so far (`spent_micro_usd`) and the requests with no known price (`unpriced_requests`). The spend includes the Sessions the run's steps started, their subagents and the runs it started. Lists of runs do not carry it. The page of a run in the Dashboard shows the same under Model spend.

Config changes: none
