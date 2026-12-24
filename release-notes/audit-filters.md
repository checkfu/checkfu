# Filter the audit log by time, actor and resource

`GET /v1/audit` and `GET /v1/audit/export` take `from`, `to`, `actor_id` and `resource_id` beside `action`, so one request answers what a key changed last week or what happened to a vault. Before, a client read the whole log and filtered it. `to` is exclusive. Filters choose which records are returned; `GET /v1/audit/verify` still checks every one.

`GET /v1/capabilities` lists `audit_filters` on servers that have this.

Config changes: none.
