# Every tool call through a Vault is recorded, also when many run at once

`POST /v1/vaults/{vault_id}/tool_calls` runs a tool only after its `vault.tool_called` entry is written. When the audit log cannot record the call, the request is answered with `503`, and the message says that the tool was not called, so the request can be sent again.

Changes at the same moment in one Workspace each keep their audit entry, however many there are.

Config changes: none
