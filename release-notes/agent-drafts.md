# An edit to an agent can be kept as a draft until it is published

`POST /v1/agents/{agent_id}` takes `target: "draft"` to keep the edit on the agent without making a version: new sessions go on using the published version. A later draft save adds to the draft, field by field, and each save is checked as an update is. The agent answers with `draft` (`base_version`, `updated_at` and `changes`), or `null` when it has none. `POST /v1/agents/{agent_id}/publish` (CLI `checkfu agents publish`, MCP `agents_publishAgent`) saves the draft as the next version and clears it; it answers 409 when there is no draft or the agent is no longer at the `version` given. An update to the published version leaves the draft alone.

Config changes: none
