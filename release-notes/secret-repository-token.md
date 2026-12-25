# The SDK takes a secret for a repository's token

In the TypeScript SDK's Promise client, `secret()` works for a repository's `authorization_token` and a coding task's `credential`, as it does for a vault credential. It stops with an error when the environment variable it reads is not set.

Config changes: none
