# A session's events list when the server sends a new event type

`sessions.events.list` of the Effect client now reads an event of a type it does not know as `unknown_event`, with the event as sent under `raw`, the same value `sessions.events.stream` gives. The rest of the page and its `next_page` arrive as usual. An event the client does know but that lacks required fields still fails the call.

The Promise client's `sessions.events.list` is unchanged: it returns every event as the server sent it, so an event of a new type keeps its own `type`.

`checkfu sessions:events list` prints such an event as it was sent, and `checkfu sessions connect --after` opens in a session that holds one.

Breaking: an item of the Effect client's events page, and of the exported `ListSessionEventsResponse` schema, can now be an `UnknownSessionEvent`. TypeScript refuses an exhaustive `switch` over `event.type` without a default branch, and a read of a field such as `created_at` before the type is checked. Add a default branch, or skip events whose `type` is `unknown_event`.

Config changes: none.
