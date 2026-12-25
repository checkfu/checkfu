# A session whose model key was revoked names the workspace's default model too

The `session.error` of type `model_credential_unavailable` told people to choose another credential on the agent. For an agent whose model is `workspace-default` or `workspace-fast` the credential is saved with the workspace's default model, so the message now names both places.

Config changes: none
