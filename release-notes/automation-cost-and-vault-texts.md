# Say what a cost filter counts, and where a vault takes effect

The API, SDK, CLI and MCP descriptions now say five things that a caller had to find out by a failed or an empty call:

- `GET /v1/usage` with `automation_id` counts what the Automation's own model and decide steps spent. Read what a Session it opened spent by `session_id`. Totals and groups do not depend on `limit`.
- An `agent` or `batch` node of an Automation needs an Environment, on the node or on the Automation. The workspace's default Environment is not used.
- `vault_ids` on a new Session lets its agent use the credentials of a vault.
- The Sessions of an eval run get no vault, so a tool that needs a credential from one fails.
- The page of a vault connect session lists services of the catalog. A credential for another server is added in the Dashboard, the CLI or over the HTTP API.

Config changes: none.
