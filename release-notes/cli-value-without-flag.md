# The CLI says when a value has no flag

`checkfu agents update agent_1 --name Reviewer` answers that `--agent-id` is missing, and now also that a value has no flag before it, with the flag to type: `Did you mean --agent-id ID?`. It did so only for an ID at the end of the command. The command still does not run.

Config changes: none.
