# Let a tool server check who is calling it

An MCP server or OpenAPI toolset can set `send_caller_token: true`. Each tool call to it then carries an `X-Checkfu-Caller` header: an EdDSA-signed token, valid for two minutes, naming the workspace, agent, session and tool call, with the server's URL as its audience. Verify it with the keys served at `/.well-known/jwks.json`. Signing keys are sealed with the vault encryption key, are replaced every 30 days, and stay published for 7 days after.

Config changes: none (signing needs `CHECKFU_VAULT_ENCRYPTION_KEYS`, which vaults already require)
