# A rerun starts at the workflow's entry

`POST /v1/automation_runs/{automation_run_id}/rerun` without `start` runs the workflow from its entry, as **Rerun** in the Dashboard does. The same holds for `checkfu automation-runs rerun`, the SDKs and the MCP tool. A workflow with several agent steps can be rerun without `start` too.

Breaking: a rerun without `start` no longer begins at the workflow's agent step. In a workflow whose agent is not the first step, the steps before it run again. To begin at the agent as before, name it: `?start=agent`, or `--start agent` in the CLI, with the ID of your agent step. An Automation without steps of its own is not affected.

Config changes: none
