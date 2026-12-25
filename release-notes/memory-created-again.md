# A memory created again starts its own history

When you delete a memory and create one at the same path, the new memory's versions start with its first save. `GET /v1/memory_stores/{memory_store_id}/memories/{memory_id}/versions`, reading one version and redacting one all answer for the memory that is there now. A deletion is no longer listed as a version.

Config changes: none.
