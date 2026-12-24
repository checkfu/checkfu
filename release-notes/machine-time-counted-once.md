# A blocking machine-time budget counts a turn's tool calls once

A budget with `metric: "machine_ms"` and `action: "block"` counted the running turn's tool calls twice when it decided on the turn's next model request, so a turn could stop with `budget_reached` when the budget had recorded about half of its `hard_limit`. Each call now counts once, when its result reaches the event log. A result reaches the log about one second after its call ends, so a model request sent sooner can still be admitted once after the limit is passed; the next one is refused. The budget's `spent_units` was always right.

Config changes: none.
