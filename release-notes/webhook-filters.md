# A webhook can be limited to some agents, sessions and automations

`POST /v1/webhooks` and `POST /v1/webhooks/{webhook_id}` take `filters`: `agent_ids`, `session_ids` and `automation_ids`, at most 50 of each. An endpoint with filters receives only the events that match every list it sets. An agent's own events, and the events of its sessions, match its id in `agent_ids`; an event that names no agent, session or automation does not match a list of them. Send `filters: {}` to clear them. Webhook responses carry `filters`, empty for an endpoint without any.

Config changes: none
