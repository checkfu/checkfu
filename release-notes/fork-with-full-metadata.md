# Fork and replay a session that holds 16 metadata pairs

A session with 16 metadata pairs can be forked and replayed. The fork or replay keeps the source session's pairs and names the source in one or two keys of its own, so its `metadata` can hold more than the 16 pairs a request may set. Existing pairs can be changed or removed. A new pair fits when the session then holds at most 16 pairs, or when the same request removes one.

Breaking: an older `checkfu` command and an older `@checkfu/sdk/effect` client cannot read a session that holds more than 16 metadata pairs. Update both, after the server, before you fork or replay a session that has 16 pairs.

The `Checkfu` client of `@checkfu/sdk`, `@checkfu/sdk/fetch` and the Python SDK need no update.

Config changes: none.
