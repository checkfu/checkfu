# A memory store stays while an automation uses it

Archiving or deleting a memory store answers 409 with the code `automation_dependency_in_use` while an automation that is not archived, even a paused one, mounts the store or uses it in a workflow step. `error.automation_id` names the automation. An automation that only reads the store in a `memory` step stops the deletion, not the archive. A store ID that a template fills in at run time is not checked. A store that only the automation's agent lists is not checked. Stores that only sessions use, and the deletion of a workspace, are not affected.

Breaking: `DELETE /v1/memory_stores/{memory_store_id}` and `POST /v1/memory_stores/{memory_store_id}/archive` answer 409 where they answered 200 for a store that an automation uses. Archive that automation or change it first.

Config changes: none
