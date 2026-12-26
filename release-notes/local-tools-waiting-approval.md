# See when a local tool run waits for an approval

`runWithLocalTools` never settled when the turn waited for something no local tool answers, such as an approval for an MCP tool. It now answers its own calls, then returns with `stopReason: "requires_action"` and the waiting calls in `pendingIds`.

Breaking: `runWithLocalTools` in the TypeScript SDK now returns with `stopReason: "requires_action"` when a turn waits for something no local tool answers, such as an approval. A script that is to go on once someone approves in the Dashboard or a chat channel must pass `onRequiresAction`: it receives the waiting calls, and the run continues to the end of the turn.

Config changes: none
