# Archive requests reject nonempty bodies

Environment, Automation, Memory Store and Vault archives now return HTTP 400 if the request includes a body, even an empty JSON object. Send `version` for Environments, `revision` for Automations or `configuration_sha256` for Memory Stores and Vaults in the query string. Omit the guard to archive unconditionally.

Config changes: none
