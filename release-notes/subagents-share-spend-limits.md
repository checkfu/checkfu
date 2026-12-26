# A model spend limit holds a turn and its subagents together

A run's `model_spend_limit_micro_usd` now counts what the run's subagents spend, and a Session's `model_spend_limit_micro_usd` is one amount for the Session and all its subagents. The parent Session keeps the count: a subagent asks it before each model request, so two subagents cannot both take the last of the money. A run's cap holds its subagents also after the run has ended, and counts a request whose cost never became known at the most it may have cost.

A subagent whose request no longer fits ends its turn with stop reason `budget_reached`. If the parent Session cannot be reached, the turn ends with `budget_unavailable`. A limit that you set on a subagent's own Session still holds, in addition to its parent's.

While you update from v0.0.9, a subagent whose parent Session still runs the old release is not held by the parent's limit until that Session has updated.

Breaking: Limits fill sooner. A run with a cap can stop with `budget_reached` where only its subagents' requests had passed the cap, and a request without a known price is refused there with `budget_unavailable`. A new subagent Session no longer has a `model_spend_limit_micro_usd` of its own; read the limit from the parent Session. Raise a limit that was set for the parent's own requests alone.

Config changes: none
