# Guard Agent archives against stale versions

Supply the version you reviewed in the query string or use `client.agents.archive(agentId, { version: 2 })`. A stale version returns HTTP 409 and keeps the active Agent intact.

Breaking: an Agent archive request with a body, even an empty JSON object, answers 400. Send none.

Config changes: none.
