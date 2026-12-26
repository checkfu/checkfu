# Clearer answers from an older CLI, and the name of the preview option in a stream URL

- When a server newer than the CLI answers a write in a shape the CLI does not know, the CLI now says that the write may have been done. `checkfu run` also names the session it opened. Before, it only said that the server did not answer like a Checkfu API.
- `sessions connect` no longer says to look before you repeat a message when it also gives the key that makes the repeat safe.
- In `@checkfu/sdk/fetch`, `operationUrl` for `sessions.events.stream` takes `"event_deltas[]"`, the name the API reads.

Breaking: in `@checkfu/sdk/fetch`, the type of the query of `operationUrl` for `sessions.events.stream` no longer has `event_deltas`. A call that used it compiled, but threw when it ran. Write `"event_deltas[]"` instead.

Config changes: none
