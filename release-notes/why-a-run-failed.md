# Find out why a run failed from its ID

Reading a Session's run at `/v1/automation_runs/{id}` still answers `404`, and the message now gives the path that reads it.

Recovering an Automation run whose Session failed still answers `409`. It used to say that the run did not fail, although `outcome=failed` lists it. It now says that the turn failed in the Session, and to rerun the run.

Over MCP, a call to an operation that MCP leaves out names the operation and where to find it. A path that MCP does not know is answered with `not_found_error` and points to `search`.

The API reference says where to read why a run that only opened a Session failed: in `error` or `stop_reason` of the Session's run.

Config changes: none.
