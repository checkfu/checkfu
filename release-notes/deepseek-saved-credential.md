# DeepSeek runs on a saved credential

DeepSeek is used like every other catalog provider: save a credential with `POST /v1/provider_credentials` or in the Dashboard under Vaults, and an Agent on a DeepSeek model picks up the workspace's one saved credential. `GET /v1/models` lists DeepSeek models for a workspace that holds such a credential. A deployment does not read `DEEPSEEK_API_KEY`.

Config changes: `DEEPSEEK_API_KEY` is no longer read; remove it from the deployment's environment and save the key as a provider credential.
