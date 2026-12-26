# Fork and replay a session that holds 16 metadata pairs

A fork or replay keeps the source session's metadata and names the source in up to two keys of its own. These keys no longer count toward the 16 pairs a request may set, so a session with 16 pairs can be forked and replayed, and such a session's `metadata` holds more than 16 pairs. Its pairs can still be changed; a new one fits once the session holds fewer than 16.

Config changes: none.
