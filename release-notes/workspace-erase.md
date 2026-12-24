# Deleting a workspace or a memory store erases all of it

Deleting a workspace now also erases its Automations, every run with its steps and stored outputs, its Memory Stores with their version history, and its Agents, Environments and other records. Before, `DELETE /v1/workspaces/{workspace_id}` erased sessions, files, artifacts, vaults, usage and the audit log, and left the rest in storage where no request could reach it. A deleted workspace's schedules also stop firing.

A run that is still at work when its workspace is deleted stops before its next step, and nothing it returns afterwards is stored. A session opened while the deletion is under way is deleted too.

Deleting a Memory Store now erases the saved versions of its memories. Before, the memories went and their history stayed in storage.

A workspace deleted before this release keeps what it left. `DELETE` on it answers as before and does not erase again.

Config changes: none.
