# A budget can cap machine time

`POST /v1/budgets` takes `metric: "machine_ms"`, the milliseconds sessions' machines spent running tool calls, the same time `GET /v1/usage` answers as `machine.duration_ms`. Each tool call is debited once to the budgets that cover its session, agent or workspace. Its soft and hard limits raise `budget.threshold_reached` and `budget.exceeded`. A `block` budget that is reached stops the covered sessions' next model request, as a spend or token budget does. A machine's setup and idle time are not counted yet.

Config changes: none.
