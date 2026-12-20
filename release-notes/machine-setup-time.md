# Machine time counts the machine's start and setup

An `agent.tool_result` that waited for its session's machine to start or wake, and to run the environment's setup, now carries `machine.setup_ms`. `GET /v1/usage` `machine.duration_ms`, the series and `machine_ms` budgets count that time with the call's own operations. Time a machine sits idle between calls is still not counted.

Config changes: none.
