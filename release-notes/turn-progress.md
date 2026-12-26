# Stop stalled turns

A turn that makes no progress for ten minutes now reports `turn_idle_timeout`. Model deltas, complete replies and tool activity refresh the idle window, which survives a restart. Tools keep their own timeouts and model requests keep their retry window. The hard turn deadline and spending limits are unchanged.

Config changes: none.
