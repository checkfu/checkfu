# Workflow steps name Environments and Vaults by file

In a project file, an `agent` step takes its own `environment_id` and `vault_ids` as paths, such as `../environments/base.yaml`, and a `batch` step takes `environment_id` as one. `checkfu export` writes them as paths when it exports the Environment or Vault too, so a workflow with such steps can be applied to another workspace. IDs work as before.

Config changes: none.
