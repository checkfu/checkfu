# Usage and budgets count the time turns spend running

`GET /v1/usage` answers `agent.duration_ms`: under the same filters as `totals`, the milliseconds the sessions' turns spent running, from when each started running to when it stopped. Time a turn waits for a tool confirmation or to be admitted is not counted. `GET /v1/usage/series` answers `machine` and `agent` for the whole range and for each bucket, including a bucket that has time and no model requests. `POST /v1/budgets` takes `metric: "agent_ms"` to cap that time, with the same alerts and blocking as the other metrics. An older server's answer without `agent` decodes as 0.

Config changes: none.
