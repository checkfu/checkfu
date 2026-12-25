# `checkfu run` names the session it created when the run is refused

When `checkfu run` creates a session and its run is then refused, for example because the workspace is paused, the message names the session and the command that uses it: `checkfu run --session <id>`. When the server failed and the prompt may still be running, it says how to check that first.

Config changes: none.
