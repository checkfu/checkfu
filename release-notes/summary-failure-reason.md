# A failed summary of older messages says why and what helps

When a conversation no longer fits the model's context window, Checkfu has the model summarize the older messages. If that summary fails, the turn's error says so and gives the reason: the model reached its output limit, even a small part did not fit the window, the model refused or wrote nothing, or what the provider answered. It also says what helps: send the message again, switch the session to another model, or start the context over with `reset-context`, after which the model no longer knows the conversation so far.

`POST /v1/sessions/{session_id}/compact` gives the same reasons.

Breaking: when the summary fails, `compact` answers `409` if a program should not repeat the request by itself, and `503` if the provider may answer later. Do not repeat the request after this `409`: read its message, which says what helps. The TypeScript SDK repeats a `503` when the request has an idempotency key, and never a `409`.

Config changes: none
