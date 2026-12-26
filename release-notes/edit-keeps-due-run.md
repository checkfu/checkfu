# An edit keeps a scheduled run that is due but has not started

When you change an Automation and leave its schedule as it is, a scheduled run that is due and waits to start, for example because the Automation is at its limit of runs, still starts. The same holds for an unpause of an Automation that is already active. A changed schedule still counts from the edit.

`POST /v1/automations/{id}` accepts a one-time `schedule` whose time has passed when it is the schedule the Automation already has, so you can send back what you read. An unpause with such a schedule is still refused if its run never started.

For a custom provider whose `price` has the same `cache_write` and `input`, the most a request can cost again includes one-hour cache writes.

Config changes: none
