# A project file names the Agent and the Memory Store of a `consolidate` step by path

`agent_id` and `memory_store_id` of a `consolidate` step take a path to the resource's file, such as `../agents/support.md`, as well as an ID. `checkfu apply` creates both before the Automation and fills in their IDs, and `checkfu export` writes the paths. One project can so be applied to several workspaces.

Config changes: none.
