# Call a connected server's tool without an agent

`POST /v1/vaults/{vault_id}/tool_calls` calls one tool of an MCP server with a credential of the vault, and answers what the server sent. Before, one call needed an automation with a tool step, a run and a read of the step's output.

A tool its server does not mark read-only is refused unless the body says `allow_writes: true`, because no agent's tool policy applies to the call. An API key needs the `vaults:write` scope. The audit log records each call as `vault.tool_called` before it is made, with the server and the tool, and as `vault.tool_finished` with whether it failed. The two share a `call_id`, and neither holds the arguments or the answer. A `vault.tool_called` with no `vault.tool_finished` may or may not have run. A call whose answer did not arrive comes back with `is_error: true`.

`GET /v1/capabilities` lists `vault_tool_calls` on servers that have this.

Config changes: none.
