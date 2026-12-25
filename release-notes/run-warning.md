# A run says what it went on without, and a message to an agent says why it failed

- A session run has `warning`: the last error the run went on after, such as an MCP server that did not answer, so that its tools were missing. Such a run completes and looked like any other; only its events told.
- `POST /v1/agents/{agent_id}/message`, and the MCP tool `message`, answer with `error` when the run failed, and with the same `warning`. A failed message answered `status: "failed"` without a reason.

Both fields are additions. A server from before this release leaves them out.

Config changes: none.
