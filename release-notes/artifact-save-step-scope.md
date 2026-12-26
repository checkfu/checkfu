# Saving an Artifact version in a workflow step needs `artifacts:write`

Breaking: saving an Artifact version in a workflow step needs `artifacts:write`, as a mount with write access does. A key or role without it gets 403 when it creates an Automation with such a step, saves, restores or publishes a draft of one, or changes the workflow, Agent, Environment or session inputs of one. Add `artifacts:write` to the keys that do this. Automations that are already saved keep running, and changing only a name, description, schedule or metadata needs no new scope.

Config changes: none.
