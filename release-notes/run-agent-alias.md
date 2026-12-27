# Run an agent on its workspace model by ID

When an agent uses `workspace-default` or `workspace-fast`, passing that same alias to `checkfu run --model` now works with the agent ID as well as its name. If the agent uses another model, the CLI explains how to select a concrete model instead.

Config changes: none
