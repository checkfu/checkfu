# Check channel settings before replacing a channel

Channel list and retrieve responses now include `has_session_inputs`. This flag tells the CLI whether the channel supplies mounted resources, shared Vaults or MCP credential bindings to conversations. It does not reveal the settings.

The CLI warns when an export omits these settings and blocks replacement, including `--rotate-secrets`, when the server reports them. On older servers, the CLI warns that replacement may drop settings. Upgrade the server and rerun the preview before replacing a channel.

Config changes: none
