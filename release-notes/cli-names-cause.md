# Clearer CLI messages for a wrong file and a reached budget

When a project file names another file of the wrong type, `checkfu apply` now says which file and field did so, for example `./automations/flow.yaml: nodes.write.environment_id must name a file of type environment, but ./vaults/ops.yaml is of type vault.` Before, it named only the file that was referred to.

When a budget stops a run, `checkfu run` and `checkfu sessions wait` now also print the command that shows which budget it was. Exit codes are unchanged.

Config changes: none
