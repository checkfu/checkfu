# A run's budget counts a Session's last request after a restart

An Automation run with `run_budget_micro_usd` is told what a Session spent each time a model request is priced. If the Session's object stopped right after its last request, before the run was told, the run's total stayed short by that request. The Session now tells the run again until the run has it.

Config changes: none
