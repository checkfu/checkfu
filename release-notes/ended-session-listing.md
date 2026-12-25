# An ended session shows as ended while its machine is slow to stop

When a session ended and the call that stops its turn or frees its workspace did not answer, a restart at that moment could leave the session listed with its old status until the call returned. The session now reports its status, usage and last run first, and then stops its machine.

Config changes: none.
