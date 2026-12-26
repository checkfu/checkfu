# Retry only the failed MCP write

MCP checks every idempotency key before starting a batch. If a keyed write loses its response, retry only the indicated call with the same key. For a write without a key, follow the answer: it says that retrying is safe, or to read the resource first.

Config changes: none
