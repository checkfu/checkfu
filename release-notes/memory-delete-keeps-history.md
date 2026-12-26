# Say what deleting a memory leaves behind

The description of `DELETE /v1/memory_stores/{memory_store_id}/memories/{memory_id}` now says that the text of the memory and of its versions stays in the store's history until the store is deleted. No request reads it after the delete. To erase the text itself, delete the store.

Config changes: none.
