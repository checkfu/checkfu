# Clearer answers when a command or file is wrong

- `checkfu apply` and `checkfu apply --dry-run` check an automation's cron schedule and time zone before changing anything. Before, the API refused a bad schedule partway through, after other files were applied.
- `checkfu sessions retrieve sess_1` now suggests `--session-id sess_1`. Before, it only said the flag was missing.
- The MCP `search` tool's description says that an operation it does not list is not available over MCP, and where to do it instead.

Config changes: none
