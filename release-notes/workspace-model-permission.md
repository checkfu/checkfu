# Clients can check who can edit default models

`GET /v1/auth/verify` now includes `permissions.workspace_default_models_write`. It is true only for the deployment's root key. Clients can use this field to show when the workspace's default models are read-only. Older deployments omit the field.

Config changes: none
