# Request errors name the missing field and list the accepted ones

The API, CLI, YAML files, MCP and the Python SDK now say `Missing field "model".` Before, it read `Missing key` with the name on the next line. An unknown field with no close match now lists what that object accepts, as in `Unknown field "out". Expected one of "done", "needs_action", "error", "not_met".` Objects with more than 12 fields keep the short message.

Config changes: none
