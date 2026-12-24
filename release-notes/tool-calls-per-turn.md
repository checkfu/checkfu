# A turn can make 500 tool calls, and stops cleanly at the limit

A turn stopped with an error after 64 tool calls, and the next message started without any of its work. The limit is now 500. A turn that reaches it says so in an `agent.message` and ends idle with the new `stop_reason` type `tool_limit`; its work stays in the conversation, so the next `user.message` continues it. The turn's deadline, its spend limit and `max_identical_tool_calls` still apply.

Config changes: none. Code that lists every `stop_reason` needs `tool_limit`.
