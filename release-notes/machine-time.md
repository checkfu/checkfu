# A Session reports all the time its machine works

A Session recorded machine time only on tool results. Work outside a tool call was missing from its events and from machine-time usage: a file an API client wrote, a process it read, a run's `verify` command, repositories cloned before the first tool call, and a process left running after the turn ended.

A new event, `session.machine_used`, carries that time with a `reason`: `request`, `background_process`, `verify` or `prepare`. Uses close together are reported once, up to a minute later, so the event can arrive while the Session is idle. Usage totals and exports include it.

The time of background processes is what the machine says they ran, so none is lost between two checks, and time that a tool call or an event already reports is not counted again. What is left when a Session is archived is reported then: that `session.machine_used` follows `session.archived`, so read it from the event list, as streams have ended.

A process left running no longer outlasts a pause: when new work in the workspace is paused, the machine sleeps at its next idle check. It used to run on until its own limit.

Config changes: none.
