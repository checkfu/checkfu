# Mark an MCP or OpenAPI tool idempotent

A toolset's `default_config` and named `configs` take `idempotent: true` for tools that have the same effect when run twice with the same input. A call to such a tool that was cut off before its result was recorded runs again instead of being reported as unconfirmed, and an unconfirmed result tells the model it may call the tool again.

Config changes: none
