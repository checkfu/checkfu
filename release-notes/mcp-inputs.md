# Validate MCP tool inputs consistently

The schemas returned by `tools/list` now describe the inputs accepted by both MCP transports. Use uppercase methods, nonblank messages, and Agent wait times from 100 through 120,000 milliseconds. Invalid inputs fail before any API calls run.

Config changes: none
