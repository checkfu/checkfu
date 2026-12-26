# A turn can run for an hour and make 500 tool calls, and stops cleanly at that limit

A turn stopped with an error after 64 tool calls, and the next message started without any of its work. The limit is now 500. A turn that reaches it says so in an `agent.message` and ends idle with the new `stop_reason` type `tool_limit`; its work stays in the conversation, so the next `user.message` continues it. Its spend limit and `max_identical_tool_calls` still apply.

A turn also stopped after 10 minutes however much it was getting done. It now has an hour, or the Agent's `turn_timeout_seconds`, which goes up to 12 hours (from one). A model request that sends nothing for 10 minutes is now ended, so a hung request does not use the hour. Without a spend cap and without backup models, the model is asked once more, and the turn ends after about 20 minutes of silence. `stream_idle_timeout_seconds` still sets another time.

Breaking: a turn can run six times as long and make almost eight times as many tool calls as on 0.0.9, so it can also cost more. Set an Agent's `turn_timeout_seconds` to 600 to keep the old deadline and `max_tool_calls_per_turn` to 64 to keep the old limit. Code that lists every `stop_reason` needs `tool_limit`.

Config changes: none
