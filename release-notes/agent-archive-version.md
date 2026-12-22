# Guard Agent archives against stale versions

Agent archive requests now reject a nonempty body with HTTP 400. Supply the version you reviewed in the query string or use `client.agents.archive(agentId, { version: 2 })`. A stale version returns HTTP 409 and keeps the active Agent intact.

Config changes: none.
