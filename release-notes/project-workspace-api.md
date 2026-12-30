# Identify a project's workspace and check for channel session settings

The authentication verification response now includes the effective `workspace_id`, even if the API key selects the workspace. Channel list and retrieve responses include `has_session_inputs` so clients can detect mounted resources, shared Vaults or MCP credential bindings without receiving the settings themselves. Both fields are optional in the SDK for compatibility with older servers.

Config changes: none
