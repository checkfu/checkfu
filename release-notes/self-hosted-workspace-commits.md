# Self-hosted workspaces save as commits

A self-hosted runner's container now runs the sandbox image's workspace agent, the way a Checkfu-hosted machine does, and the agent saves the workspace through the runner relay to the session's workspace storage. A self-hosted session's workspace is commit-backed: `workspace_history`, `workspace_diff` and `workspace_restore` work there, and a fork starts from the files the session wrote. Each new machine is asked whether its agent answers. A machine whose image has no agent, such as an operator's own `--image`, or one started by an older runner, keeps saving archives as before and the model is told nothing.

Config changes: none. Update the runner (`checkfu runner`) to get commit-backed workspaces.
