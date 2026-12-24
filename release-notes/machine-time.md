# A Session reports all the time its machine works

A Session recorded machine time only on tool results. Work outside a tool call was missing from its events and from machine-time usage: a file an API client wrote, a process it read, a run's `verify` command, repositories cloned before the first tool call, and a process left running after the turn ended.

A new event, `session.machine_used`, carries that time with a `reason`: `request`, `background_process`, `verify`, `prepare` or `interrupted_call`. Uses close together are reported once, up to a minute later, so the event can arrive while the Session is idle. Usage totals and exports include it.

A tool call that an interrupt or an archive stops has no result to carry its time, so `interrupted_call` reports it. Before, that time was lost.

None of a background process's time is lost between two checks, and time that a tool call or an event already reports is not counted again. What is left when a Session is archived is reported then: that `session.machine_used` follows `session.archived`, so read it from the event list, as streams have ended.

When two checks of the machine a minute or more apart both see a process running, all of the time between them counts, whatever the files in the machine say. A machine that was already awake when a deployment is updated is counted from its first check after the update.

A machine that does not answer a check is asked again a minute later and is put to sleep after three minutes without an answer.

Before the machine sleeps, the Session is told of every process with `wake_on_exit` that ended, with its exit code. One that ended just before the machine slept used to be reported as "ended when the machine stopped".

A process left running no longer outlasts a pause: when new work in the workspace is paused, the machine sleeps at its next idle check. It used to run on until its own limit.

Config changes: none.
