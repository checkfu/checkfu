# Refusals and MCP search name the next step

- Recovering a failed workflow run that has no recoverable step now says to rerun it. A run that did not fail says so instead.
- MCP `search` for an endpoint name it does not have, such as `vaults_createCredential`, now says so in `note` and lists the nearest endpoints. It used to return an empty list.

Config changes: none.
