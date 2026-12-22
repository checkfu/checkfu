# Retry only the failed MCP write

MCP checks every idempotency key before starting a batch. If a keyed write loses its response, retry only the indicated call with the same key. Check the resource before retrying an unkeyed write.

Config changes: none
