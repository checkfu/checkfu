# runWithLocalTools leaves calls of tools it does not have

When the agent calls a custom tool that is not in `tools`, `runWithLocalTools` in the TypeScript SDK now leaves the call waiting, because the tool may belong to another client. It answers its own calls, then returns with `stopReason: "requires_action"` and the call in `pendingIds`, or reports it to `onRequiresAction`. The Python SDK already does this.

Breaking: `runWithLocalTools` no longer answers such a call with the error `Unknown local tool`, so the turn waits instead of going on. Add every custom tool of the agent that your program answers to `tools`. For a call in `pendingIds` that no other client answers, send a `user.custom_tool_result` with that ID as `custom_tool_use_id`.

Config changes: none.
