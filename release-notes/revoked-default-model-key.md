# A session whose model key was revoked names the key and both ways on

The `session.error` of type `model_credential_unavailable` told people to choose another credential on the agent. For an agent whose model is `workspace-default` or `workspace-fast` the credential is saved with the workspace's default model, so the message now names both places. It also names the credential, says how to move the session to an agent version with an active one, and warns that a session or profile that names an older version of the agent still gets the old credential.

Config changes: none
