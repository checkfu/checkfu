# The MCP execute_write tool is marked destructive

`execute_write` can delete sessions, artifacts, memory stores and whole workspaces, so its MCP annotations now say `destructiveHint: true`. A client that skips confirmation for non-destructive tools now asks before running it.

Config changes: none
