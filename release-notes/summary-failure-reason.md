# A failed summary of older messages says why and what helps

When a conversation no longer fits the model's context window, Checkfu has the model summarize the older messages. If that summary fails, the turn's error now says so. It gives the reason: the model reached its output limit, even a small part did not fit the window, the model refused, or what the provider answered. It also says what helps: send the message again, switch the session to another model, or start the context over with `reset-context`, which drops what the model knows of the conversation. Before, the error was only "The model provider returned an error."

`POST /v1/sessions/{session_id}/compact` gives the same reasons.

Breaking: `compact` answers `409` instead of `503` when the summary failed for a reason that a repeat does not change. It still answers `503` when the provider may answer later. The TypeScript SDK repeats a `503` by itself but not a `409`, so a summary that keeps failing is no longer paid for several times.

Config changes: none
