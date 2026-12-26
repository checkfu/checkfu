# Memories in an archived store can be redacted

`POST /v1/memory_stores/{memory_store_id}/memories/{memory_id}/redact` works in an archived memory store. Sessions still read an archived store, so a value that should not be there can now be hidden from them: the latest version and the live content, or an older version by its `version_id`. The store stays archived and takes no other change: creating, updating or deleting a memory still answers `409`.

Config changes: none
