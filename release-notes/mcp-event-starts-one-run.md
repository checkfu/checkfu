# One MCP event starts one run

An MCP event could start its Automation twice: when two copies of the event arrived at the same moment, or when the server stopped after it started the run and before it recorded the event, and the event was sent again. The event now belongs to the run it starts, so every further copy answers `200` with the same `run_id`. A copy that arrives while that run is still being made waits for it, for up to about five seconds. If the run is still not there, the answer is `429` with "The run for this event is still starting." instead of the message about the firing limit.

An event whose run was started by an earlier release, and that was not recorded, can still start one more run if it is sent again after the upgrade.

Config changes: none.
