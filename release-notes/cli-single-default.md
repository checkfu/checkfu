# Concurrent first runs share a default agent

Two simultaneous `checkfu run` commands in a new workspace now use one default agent. Each prompt still has its own session. Update the server before the CLI so it accepts the new `if_name_exists` field.

Config changes: none
