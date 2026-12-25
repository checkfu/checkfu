# Archive requests reject nonempty bodies

To guard an archive, send `version` for Environments, `revision` for Automations or `configuration_sha256` for Memory Stores and Vaults in the query string. Omit the guard to archive unconditionally.

Breaking: an Agent, Environment, Automation, Memory Store or Vault archive request with a body, even an empty JSON object, answers 400. Send none.

Config changes: none
