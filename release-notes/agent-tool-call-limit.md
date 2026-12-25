# An agent can set how many tool calls a turn makes

An agent takes `max_tool_calls_per_turn`, from 1 to 1,000. Before, every turn stopped at 500 calls: too many for an
agent that should answer after a few, and too few for some long jobs.

A turn that reaches its agent's limit ends the way it did at 500: it names the limit in an `agent.message` and goes idle with
`stop_reason` type `tool_limit`, and the next `user.message` continues the work. Calls its subagents make count too.
The limit is pinned into each agent version, and `null` on update removes it. `GET /v1/capabilities` lists
`tool_call_limit`.

Config changes: none. Agents without the setting keep the limit of 500.
