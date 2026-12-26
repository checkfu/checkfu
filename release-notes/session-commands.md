# Build a command menu for a Session

`GET /v1/sessions/{session_id}/commands` lists the built-in actions for compacting and resetting context, with their POST paths, and the skills mounted by the Session and its Agent. Previously a client had to read the resources and supply its own list of actions. A client can check for `session_commands` in `GET /v1/capabilities`.

Config changes: none.
