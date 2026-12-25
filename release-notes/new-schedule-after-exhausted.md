# A new schedule on an Automation that finished its one-time run counts as a new schedule

When an Automation is paused with `pause_reason: "schedule_exhausted"` and gets a new schedule, `pause_reason` becomes `manual`. Unpause it to start the schedule. If a new one-time run comes due before that, unpausing answers 400 and names the missed time.

Config changes: none
