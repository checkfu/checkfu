# A stopped tool call reports its machine time

A tool call that an interrupt or an archive stopped had no result to carry its machine time, so that time was missing from the Session's events and from machine-time usage. `session.machine_used` now reports it, with the new `reason` `interrupted_call`.

When a Session is archived in the middle of a call, the event can follow `session.archived`, so read it from the event list.

Config changes: none.
