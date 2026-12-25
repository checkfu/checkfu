# `runWithLocalTools` delivers a tool's result when the session socket drops

With `transport: "websocket"`, a socket that closed while a local tool ran made `runWithLocalTools` fail with "No available tool channel." after the tool had already run, and its result was lost. The result is now sent over HTTP. Both sends carry one event ID, so a result the socket delivered before it dropped is recorded once. A result the API refuses is still raised as its error.

Config changes: none
