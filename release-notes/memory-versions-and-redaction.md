# A memory's version history and redaction are in the API

`GET /v1/memory_stores/{memory_store_id}/memories/{memory_id}/versions` lists the versions saved for one memory, newest first, with who saved each (`api` or `session:<id>`) and when; `.../versions/{version_id}` reads one with the content it had then. `POST .../memories/{memory_id}/redact` with a `reason` hides a version's content from reads, the latest one unless `version_id` names another. Redacting the latest version also replaces the memory's live content with a redaction marker, so sessions stop reading it. Redaction hides content from reads only: its bytes stay in the store's history until the store is deleted. The CLI has `memory-stores:memories:versions list` and `retrieve` and `memory-stores:memories redact`; MCP has `memoryStores_listMemoryVersions`, `memoryStores_getMemoryVersion` and `memoryStores_redactMemory`.

Config changes: none
