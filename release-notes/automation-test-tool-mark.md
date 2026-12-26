# The automation test tool is no longer marked read-only for MCP clients

`automations_testAutomation` can ask the configured model provider, which incurs its usual token charges, so the MCP server now describes it with `readOnly: false`. It still saves no changes, opens no session and calls no workflow tools.

A client that decides on approvals by this mark in the MCP server's `search` results now sees a tool that needs an approval. The call goes through `execute_write` as before, and `tools/list` is unchanged. When the reply to such a call is lost, the error no longer says that retrying is safe, because the model may already have been asked.

Config changes: none.
