# The agent harness field is gone

Every agent runs on the same runtime, so the API no longer takes or returns `harness`. It is removed from agents, the agent on a session, a session's runtime, `POST /v1/sessions/{id}/runtime` and `GET /v1/models`, and from the SDKs, the CLI flags and the MCP tools.

Breaking: a request that still sends `harness` in its body is refused with 400. Remove it from agent files too.

Breaking: the `checkfu` command and the TypeScript Effect client of release 0.0.9 or older cannot read an agent or a session from a server of this release, because they require `harness` in the answer. Upgrade them right after the server. The Promise client and the Python client do not check answers and read them as before.

Breaking: `AGENT_HARNESSES` and `SessionRuntimeSelection` are no longer exported from `@checkfu/sdk/effect` and `@checkfu/sdk/Schemas`. Delete code that uses `AGENT_HARNESSES`. In place of `SessionRuntimeSelection`, use `AgentModel` for the model.

Config changes: none.
