# The TypeScript SDK names why a tool result was refused over a WebSocket, checks the key of a generic request, and caps reconnect waits

- A tool result refused over `transport: "websocket"` rejects with the same error class, message and `requestId` as over HTTP, such as `ConflictError`. It was a plain `Error` reading "Tool result refused (HTTP 409)", which `resumeToolCalls` could not tell from a lost connection.
- `stream.withResponse()` over a WebSocket has the stream's `request_id`.
- `client.request`, `post` and `patch` check `idempotencyKey` before sending, in the Promise and Effect clients: a key that is not valid header text is a `BadRequestError`, as for the resource methods, and no longer sent or retried.
- A stream waits at most one minute between two connections. With a large `maxReconnectAttempts` the doubling wait reached hours.

Config changes: none
