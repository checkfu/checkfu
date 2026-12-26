# Choosing a model waits for unanswered tool actions

`POST /v1/sessions/{session_id}/runtime` answers 409 while a tool call of the Session waits for its confirmation or result, as it does while a turn runs. Answer the call, or end the waiting turn with a message or an interrupt, then choose the model. The waiting turn finishes on the model it started with.

Breaking: `POST /v1/sessions/{session_id}/runtime` answers 409 while a tool call waits for its confirmation or result, where it answered 200. Answer the call or end the turn first, then choose the model.

Config changes: none.
