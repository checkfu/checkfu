# A refused session names the credentials that match

When more than one credential in a session's vaults matches an MCP server or an `openapi_toolset`, the `mcp_server_credentials_ambiguous` error lists them by ID. A caller that can read vaults also gets each credential's display name and whether its sign-in has to be renewed. The message gives both ways out: archive a credential, or name one in `mcp_server_credentials`.

Config changes: none.
