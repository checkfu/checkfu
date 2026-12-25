# Ask a server for twelve newer features by name

`GET /v1/capabilities` now lists these names, so a client can check for a feature before it uses it:

- `artifact_write_mount`: `access: "read_write"` on an artifact mount.
- `batch_runs`: `POST /v1/runs/batch`.
- `deferred_tools`: `deferred` on a custom tool.
- `input_steering`: `POST /v1/sessions/{session_id}/inputs/{input_id}/steer`.
- `repeating_messages`: `repeat` on a `user.message`.
- `run_budget`: `run_budget_micro_usd` on an Automation.
- `session_agent_version`: `agent_version` on a Session update.
- `session_settled`: `settled` on a Session.
- `workspace_models`: `default_model` and `default_fast_model` on a workspace.

A server with channels switched on also lists:

- `channel_agent_updates`: `agent_updates` on a channel.
- `channel_files`: `files` on a message sent to a channel conversation.
- `channel_pairing`: `POST /v1/inbound_channels/{channel_id}/pairing_codes`.

Servers built before this release can have some of these features without naming them.

Config changes: none
