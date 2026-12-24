# Machine time counts for parallel tool calls that share an id

When a model asked for two tool calls in one reply under the same call id, neither call reached the Session's event log, so the time they ran in the machine was missing from the Session's usage and from `machine_ms` budgets. Such a call is now in the log if it ran in the machine: its `agent.tool_use` has an empty `input` with `truncated: true`, because which arguments belong to which result is unknown, and its `agent.tool_result` has the result and the machine time.

Config changes: none.
