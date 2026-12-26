# DeepSeek runs on a saved credential

DeepSeek is used like every other catalog provider: save a credential with `POST /v1/provider_credentials` or in the Dashboard under Models, and an Agent whose DeepSeek model is saved after that picks up the workspace's one saved credential. On an Agent saved before, set `model.provider_credential_id`. `GET /v1/models` lists DeepSeek models for a workspace that holds such a credential. A deployment does not read `DEEPSEEK_API_KEY`.

Breaking: `DEEPSEEK_API_KEY` is ignored. Before you deploy, save the key as a provider credential in each workspace that runs DeepSeek models, and set `model.provider_credential_id` on their agents.

Config changes: `DEEPSEEK_API_KEY` is no longer read. A deployment that still sets it deploys and runs without an error and the variable is ignored: DeepSeek models leave `GET /v1/models` until a workspace saves a DeepSeek credential. On the variable alone those models could not finish a turn, so remove it and save the key as a provider credential.
