# Subagents can run as sessions of their own

An agent with `subagents` set now also gets six tools that run a subagent as a session of its own: `subagent_start`, `subagent_read`, `subagent_message`, `subagent_wait`, `subagent_stop` and `subagent_list`. A child session has the parent's agent version, environment, resources and credentials. It starts from its own branch of the parent's workspace as saved at the parent's last turn, and it is listed with the other sessions. The parent keeps working while its children run. It reads their events, sends them messages, and waits for them for up to 600 seconds per call. A session starts at most 64 subagents. The `subagent` tool, which runs a child inside the parent's turn, still works.

Config changes: none
