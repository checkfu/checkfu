# Change feeds and MCP event subscriptions

A change feed that holds several pages is read one page a second until it is empty. Repeating the create of an MCP event subscription with the same `Idempotency-Key`, or its delete, finishes a call that stopped part way: the subscription receives its events, and its lease at the MCP server is removed.

Config changes: none
