# The CLI says that a message cancels a waiting tool call

- When a turn waits for a tool call, `checkfu run` and `checkfu sessions wait` now name `checkfu sessions connect`, where you see the call and answer it. They also say that any other message, even "yes", cancels the call.
- In a terminal, `checkfu sessions connect` says the same under the calls that wait.

Config changes: none.
