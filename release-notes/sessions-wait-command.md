# Wait for a session to finish from the CLI

`checkfu sessions wait --session-id ID` returns when nothing more happens in the session: no turn runs or is about to start, and none of its subagents or background processes is still working. It prints the last run as JSON. It exits `0` when that run completed with a reply, `1` when it ended in a refusal, `3` when it waits for an approval or a tool result, `7` when `--timeout SECONDS` passes first, and otherwise with the code `checkfu run` uses for a failed run. A script no longer has to poll the session, its inputs and its processes.

Config changes: none.
