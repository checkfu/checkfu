# Failures grouped into issues by agent version

When an agent version's runs fail with the same error type three times within a day, the workspace opens an issue for that version and error type. The issue shows how many of its runs failed, when the first and last failures happened, and the newest failed runs as examples. `GET /v1/issues` lists issues with the newest failure first, filtered by agent, version and status. `GET /v1/issues/{id}` reads one issue, and `POST /v1/issues/{id}` marks it `open`, `resolved` or `ignored`, with a resolution note. A resolved issue opens again at its next failure, and an ignored one stays ignored. The CLI commands are `issues list|retrieve|update`. The MCP tools are `issues_list`, `issues_retrieve` and `issues_update`.

Config changes: none. Tenant storage gains a `failure_issues` table and an index of the run index by error type (migration 36).
