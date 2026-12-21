# Sessions can wait for remote MCP tasks

When an MCP server advertises the 2026-07-28 tasks extension and returns a task, Checkfu checks its progress in the same turn. Interrupting the turn requests cancellation on the server. Each request keeps the existing size and time limits. The session counts toward the workspace running-turn limit while it waits. Tasks that ask for more input are cancelled.

Config changes: none.
