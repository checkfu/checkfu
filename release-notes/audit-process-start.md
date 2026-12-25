# The audit log records a process started through the API

`GET /v1/audit` now has `session.process_started` for each `POST /v1/sessions/{session_id}/processes`: who sent the request, the Session, the process ID and the program, such as `npm`. The record never holds the program's arguments or the environment values in front of it. `program` is `null` when the command does not start with a plain program name, for example when a quoted value comes first.

Processes that the agent starts itself are not in the audit log. They are in the Session's events, as before.

Config changes: none.
