# Unpausing an Automation asks for a new time when its one-time run was missed

`POST /v1/automations/{automation_id}/unpause` takes an optional body with `schedule`. An Automation with a one-time schedule whose time passed without a run answers 400, as creating one does: send a later one-time schedule, a cron schedule, or `schedule: null` to unpause for its other triggers only. Everything else unpauses with no body, as before, also after the one-time run has started.

Breaking: unpausing past a missed one-time run answered 200 before. In the TypeScript SDK, `client.automations.unpause(id, options)` is now `client.automations.unpause(id, params, options)`.

Config changes: none
