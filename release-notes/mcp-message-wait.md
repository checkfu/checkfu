# Allow time to receive an Agent reply

MCP reserves transport time in addition to the requested Agent wait. Both `message` and `execute_write` can now return the Session and run IDs when the Agent is still working at the end of the wait.

Config changes: none
