# Skip local tools already answered by another client

When a session pauses for several calls, the TypeScript SDK now waits for the updated list after each local result. If another client answers a later call while your handler runs, `runWithLocalTools` skips that handler. Two clients can still start the same call concurrently.

Config changes: none
