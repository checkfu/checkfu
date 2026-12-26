# The TypeScript client refuses a parameter the event stream does not take

`client.sessions.events.stream(session_id, { from: 50 })` left the name it does not know out and streamed every event. It now rejects with `BadRequestError` before sending, as the client's other methods do: "sessions.events.stream takes no query parameter from. It takes after, event_deltas, include." A name whose value is `undefined` or `null` is still left out.

Breaking: JavaScript callers, and TypeScript callers that pass a wider object than `StreamSessionEventsParams`, get `BadRequestError` (status 400, no request ID) where the extra name was ignored. Remove or correct the name.

Config changes: none
