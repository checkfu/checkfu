# A model spend limit holds a turn and its subagents together

A run's `model_spend_limit_micro_usd` now counts what the run's subagents spend, and a Session's `model_spend_limit_micro_usd` is one amount for the Session and all its subagents. The parent Session keeps the count, and a subagent asks it before each model request.

- A run's cap counts requests in flight at the most they were expected to cost, so two subagents cannot both take the last of its money. A Session's limit counts what is settled: requests that are in flight when it is reached still finish and count.
- A run's cap holds every turn that the parent's messages start in a subagent, also after the run has ended. A turn that a person starts in the subagent's Session is held by the parent Session's limit only.
- A subagent's request whose cost never became known counts at the most it was expected to cost, and the parent can go on. Without a known maximum it stops a Session that has a limit, as the Session's own request does.

A subagent whose request no longer fits ends its turn with stop reason `budget_reached`. If the parent Session cannot be reached, the request is not sent, and the subagent tries again like after any other lost connection. A limit that you set on a subagent's own Session still holds, in addition to its parent's.

While you update from v0.0.9, a subagent whose parent Session still runs the old release is not held by the parent's limit until that Session has updated. Subagents started before the update keep the smaller limit they got then; raising the parent's limit does not raise it.

Breaking: Limits fill sooner. A run with a cap can stop with `budget_reached` where only its subagents' requests had passed the cap, and a request without a known price is refused there with `budget_unavailable`. A new subagent Session no longer has a `model_spend_limit_micro_usd` of its own; read the limit from the parent Session. Raise a limit that was set for the parent's own requests alone.

Config changes: none
