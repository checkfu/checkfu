# An empty body no longer stops a call over MCP

`execute_write` takes `"body": {}` on an endpoint that takes no body and sends the call without one. Before, starting an automation this way was refused, though the body said nothing. A body with fields is still refused with their names.

Config changes: none
