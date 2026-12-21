# Session sockets for local tools

The Promise SDK can now stream events and return custom tool results over the same WebSocket. Set `transport: "websocket"` on the event stream or on `runWithLocalTools`. SSE remains the default. Socket reconnects resume from the last delivered sequence.

Config changes: none.
