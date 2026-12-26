# An event stream survives a minute without a network, then says how to resume

- Once a session's event stream has opened, both TypeScript clients, both Python clients and the CLI try for about a minute to connect again. It was about 8 seconds in TypeScript and the CLI and about 15 in Python. In TypeScript and the CLI, a stream that never opens fails as fast as before; for Python see the note "The Python client waits at most 60 seconds for a stream to open".
- The error at the end names the last event's `seq` and the call that goes on from there. In Python it is a note on the error.
- `client.sessions.events.stream` in Python takes `max_reconnect_attempts=`, with the meaning of `maxReconnectAttempts` in TypeScript: `0` fails at once.
- `checkfu sessions:events stream` and `checkfu sessions connect` write a line to stderr when they lose the connection. Their error names the command that goes on from the last event.

Config changes: none.
