# Keep files written in the same turn when an agent restores its workspace

`workspace_restore` now first saves the files the agent wrote earlier in the same turn while its machine was not running. Before, a restore could lose them, although the tool says the files as they were are saved.

Config changes: none.
