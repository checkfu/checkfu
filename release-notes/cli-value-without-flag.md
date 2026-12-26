# The CLI names a value given without its flag

`checkfu agents update agent_1 --name Reviewer` answers that `--agent-id` is missing, and now also that `"agent_1"` has no flag before it, with the flag to type. It did so only for an ID at the end of the command. The command still does not run.

Config changes: none.
