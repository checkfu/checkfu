# An agent can run on its workspace's default model

A workspace has two settings, `default_model` and `default_fast_model`, set with `POST /v1/workspaces/{id}`: a model `id` and the saved credential it runs on. An agent whose model is `workspace-default` or `workspace-fast` runs on them, so moving every such agent to a newer model is one request instead of a new version of each.

- A session takes the model when it opens and keeps it until it moves to another Agent version, as do its forks and the copies of its agent it starts as subagents. The session's `agent.model.id` shows the model it runs on. Changing the setting does not change open sessions.
- The setting is checked like an agent's model: a model that is unknown or retired, or a credential of another provider, is refused.
- Such an agent may set `effort`. It takes no `provider_credential_id` and no `fallbacks`, because both depend on the provider.
- A setting that an active agent runs on cannot be cleared: the request answers 409 and names the agent. Setting it to another model works at any time.
- While a setting is unset, an agent that names it cannot be saved, and an older version of an agent that names it starts no session, whatever would open it. The error names the setting. An Automation run of such a version fails with that error, and an Automation of one agent pauses.
- Only the deployment's root key may change the settings, as with a workspace's limits. Each change is in the audit log as `workspace.default_models_changed`.

Breaking: `workspace-default` and `workspace-fast` are refused as the ID of a custom provider or of one of its models. Rename one that uses either name before you deploy.

Agents that name a model are not affected.

Before you roll back to an older release, give every agent on `workspace-default` or `workspace-fast` a model of its own, and every open session of such an agent too (`POST /v1/sessions/{session_id}/runtime`). An older release does not know the two names, and the first message to such a session ends the session for good.

Tenant storage gains two columns on `workspaces` (migration 71).

Config changes: none
