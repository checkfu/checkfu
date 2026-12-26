# The TypeScript client refuses a parameter the event stream does not take

`client.sessions.events.stream(session_id, { from: 50 })` left the name it does not know out and streamed every event. It now rejects with `BadRequestError` before sending, as the client's other methods do: "sessions.events.stream takes no query parameter from. It takes after, event_deltas, include." A name whose value is `undefined` or `null` is still left out.

Breaking: `sessions.events.stream` of the TypeScript SDK's Promise client refuses a name it does not take in its second argument. JavaScript callers, and TypeScript callers that pass a wider object than `StreamSessionEventsParams`, get `BadRequestError` (status 400, no request ID) where the extra name was ignored. Correct the name or remove it. Options such as `signal` and `headers` go into the third argument.

Config changes: none
