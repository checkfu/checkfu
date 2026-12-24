# The agent harness field is gone

Every agent runs on the same runtime, so the API no longer takes or returns `harness`. It is removed from agents, the agent on a session, a session's runtime, `POST /v1/sessions/{id}/runtime` and `GET /v1/models`, and from the SDKs, the CLI flags and the MCP tools.

Breaking: a request that still sends `harness` in its body is refused with 400. Remove it from agent files too.

Config changes: none.
