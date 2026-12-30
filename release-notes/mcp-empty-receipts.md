# Stop MCP writes when a receipt is missing

If Checkfu accepts an MCP call but returns an empty response where JSON was expected, the tool reports an unknown outcome. A batch stops at that call and lists the remaining calls it skipped. For a keyed write, retry only that call with the same arguments and key.

Config changes: none
