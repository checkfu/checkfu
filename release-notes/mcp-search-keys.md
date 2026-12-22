# MCP search shows which calls accept idempotency keys

Check the endpoint’s `idempotencyKey` field before calling `execute_write`. It says whether a key is optional or required. Leave out `idempotency_key` when the field is absent.

Config changes: none
