# MCP reads budgets, usage, the audit log and inbound channels

`execute_read` now answers these reads, and `search` finds them:
- `GET /v1/budgets` and `/v1/budgets/{budget_id}`;
- `GET /v1/usage` and `/v1/usage/series`;
- `GET /v1/audit` and `/v1/audit/verify`;
- the inbound channel list, retrieve, conversations, events and identities reads.

Before, MCP refused every one of them, so a client asking what the workspace spent got no answer.

Writes to these resources and `GET /v1/audit/export` stay excluded. The docs list every operation MCP excludes in a table generated from the API.

Config changes: none
