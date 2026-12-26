# Fork and replay a session that holds 16 metadata pairs

A session with 16 metadata pairs can be forked and replayed. The fork or replay keeps the source session's pairs and names the source in one or two keys of its own, so its `metadata` can hold more than the 16 pairs a request may set. Existing pairs can be changed or removed. A new pair fits when the session then holds at most 16 pairs, or when the same request removes one.

Update the CLI and code that uses `@checkfu/sdk/effect` to read a session that holds more than 16 pairs. The `Checkfu` client of `@checkfu/sdk`, `@checkfu/sdk/fetch` and the Python SDK need no update.

Config changes: none.
