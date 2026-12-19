# A subagent's calls are logged before its result

The tool calls a subagent makes are now logged between the parent's `subagent` tool use and its tool result, so a client that reads events by `seq` sees the child's calls nested under a call that is still open.

Config changes: none
