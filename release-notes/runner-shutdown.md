# Stop runner jobs together during shutdown

A self-hosted runner now interrupts all active jobs before waiting for their reports. It reports a cleanup failure if machine removal fails or times out.

Config changes: none
