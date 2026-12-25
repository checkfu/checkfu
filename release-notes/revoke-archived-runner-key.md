# Revoke the runner key of an archived environment

`DELETE /v1/environments/{environment_id}/runner_key` and `checkfu environments delete-runner-key` also work on an archived self-hosted environment. Its runners stop authenticating at once, and the audit log records it. An archived environment still gets no new key.

Config changes: none.
