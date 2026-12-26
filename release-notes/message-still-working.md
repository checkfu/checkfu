# What to do when an agent is still working

Over MCP, `message` returns `queued` or `running` when its wait ends before the agent does. The answer now has `next`: the request that reads the agent's reply, and that sending the message again starts another paid run. With an `idempotency_key`, repeating the call waits for the same run.

Config changes: none.
