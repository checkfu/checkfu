# Parked tool calls survive an observer disconnect

When a task graph subscription fails or ends, a session can still ask for approval or a custom tool result. Checkfu checks the same operation for pending calls until it pauses or finishes.

No configuration changes are required.
