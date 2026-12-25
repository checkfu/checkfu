# Tool calls that are refused count toward the turn's limit

A turn stops at 500 tool calls, or at its agent's `max_tool_calls_per_turn`. Only calls that could run were counted. A
model that kept calling a tool that does not exist, or kept sending arguments the tool does not take, went on until
its spend limit or deadline. Those calls count now, and so do calls a tool policy refuses, so the turn ends with
`stop_reason` type `tool_limit`.

Config changes: none.
