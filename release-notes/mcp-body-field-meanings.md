# MCP search says what each body field means

Searching for one endpoint by its name, such as `automations_createAutomation`, now also returns `bodyFields`: what each field at the top of the request body means, a line for each. For a workflow this includes how a step reads the output of an earlier step and how a branch ends.

The texts of vaults, connect sessions, artifacts, uploads in parts, automations and automation runs say which call does the next part of the job: how a credential gets into a vault, how to hand over a text file over MCP, and how to find a failed run and why it failed.

Config changes: none.
