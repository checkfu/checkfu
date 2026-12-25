# The Python client runs local tools

`client.run_with_local_tools(session_id, prompt, tools)` on `Checkfu` and `AsyncCheckfu` sends a prompt, follows its turn and answers the agent's custom tool calls with functions of your program. It returns the agent's last message, the stop reason and each call it answered. A turn that waits for an approval or another person's answer returns with `requires_action` and the waiting calls in `pending_ids`.

Config changes: none.
