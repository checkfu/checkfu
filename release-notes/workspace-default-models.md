# An agent can run on its workspace's default model

A workspace has two settings, `default_model` and `default_fast_model`, set with `POST /v1/workspaces/{id}`: a model `id` and the saved credential it runs on. An agent whose model is `workspace-default` or `workspace-fast` runs on them, so moving every such agent to a newer model is one request instead of a new version of each.

- A session takes the model when it opens and keeps it, as do its forks and the copies of its agent it starts as subagents. The session's `agent.model.id` shows the model it runs on. Changing the setting moves new sessions only.
- The setting is checked like an agent's model: a model that is unknown or retired, or a credential of another provider, is refused.
- Such an agent may set `effort`. It takes no `provider_credential_id` and no `fallbacks`, because both depend on the provider.
- A setting that an active agent runs on cannot be cleared: the request answers 409 and names the agent. Setting it to another model works at any time.
- While a setting is unset, an agent that names it cannot be saved, and an older version of an agent that names it starts no session. The error names the setting.
- Only the deployment's root key may change the settings, as with a workspace's limits. Each change is in the audit log as `workspace.default_models_changed`.

Agents that name a model are not affected. `workspace-default` and `workspace-fast` are refused as the ID of a custom provider or of one of its models. After a rollback to an older release, agents on `workspace-default` or `workspace-fast` run no turn until the deployment is on this release again.

Config changes: none. Tenant storage gains two columns on `workspaces` (migration 70).
