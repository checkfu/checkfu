# See when a local tool run waits for an approval

`runWithLocalTools` never settled when the turn waited for something no local tool answers, such as an approval for an MCP tool. It now answers its own calls, then returns with `stopReason: "requires_action"` and the waiting calls in `pendingIds`.

Breaking: a script that waits while someone approves in the Dashboard or a chat channel must pass `onRequiresAction`. It receives the waiting calls, and the run continues to the end of the turn.

Config changes: none
