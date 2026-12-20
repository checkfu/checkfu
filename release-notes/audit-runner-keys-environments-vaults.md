# The audit log records runner keys, new Environments and Vault renames

`GET /v1/audit` now has `environment.created` (name, type and networking), `environment.runner_key_created` (with `replaced` when it replaced a key), `environment.runner_key_deleted`, and `vault.updated` (the name before and after, and whether metadata changed). Deleting a runner key that is already gone, or sending a Vault's current name again, adds no record. No record holds a runner key.

Config changes: none.
