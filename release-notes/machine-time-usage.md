# Usage reports the time machines spent running tool calls

`GET /v1/usage` now answers `machine.duration_ms`: the milliseconds the Sessions' machines spent running tool calls, under the same `from`, `to`, `agent_id`, `session_id` and `automation_id` filters as `totals`. Each tool call is counted once, from the machine time already shown on its `agent.tool_result` event, and kept for the same 35 days as raw usage rows. A machine's setup and idle time are not counted yet, and machine time is not priced or held against budgets.

Config changes: none.
