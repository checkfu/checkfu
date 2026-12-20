# Replay a recorded turn without running its tools

`POST /v1/sessions/{session_id}/replay` with `{ "turn": N }` forks the session just before turn N's message and sends that message again. The model runs anew. No tool runs: each tool call is answered with the result the same call (same name and arguments) got in the recorded turn, and a call the recorded turn did not make gets an error. The fork carries `replay_of_session_id` and `replay_of_turn` in its metadata, so its runs and events can be read beside the original's. The CLI command is `sessions replay-turn`, and the MCP tool is `sessions_replayTurn`.

A turn can be replayed once it has ended and if it started from a message of its own. The replay sends only the text of that message; images are not sent again. Recorded results over 1 MiB in total are refused.

Config changes: none
