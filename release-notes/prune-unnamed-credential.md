# Respect omitted model credentials when pruning Agents

When an Agent file leaves out `model.provider_credential_id`, `checkfu apply` now records that choice even if the Agent has no saved credential yet. Assigning its first credential later no longer blocks `--prune` after you remove the file. Explicit IDs, explicit `null` and unrelated remote edits still have drift protection.

For an older project, apply the file once before removing it and commit the updated `checkfu-lock.json`. A dry run leaves the old lock unchanged.

Config changes: none
