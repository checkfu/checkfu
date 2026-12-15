# Declare a chat channel next to its agent in a project

A project can now hold `channels/<name>.yaml` files. Each names the catalog channel (`channel: telegram`), the agent that answers on it (`agent: ../agents/support.md` or an agent ID), and the environment variable that holds the bot token (`token_env: TELEGRAM_BOT_TOKEN`). `environment` can be left out when the project has exactly one; `senders`, the channel's non-secret inputs such as Slack's `application_id`, and `signing_secret_env` or `verification_token_env` go in the same file. Secrets are never written in the file: a `token` or `signing_secret` field is refused.

`checkfu apply` stores the token in the "Channel credentials" vault, creates the channel, and prints its registration, receiver URL and the steps left at the vendor. Re-applying an unchanged file does nothing and does not read the token again. Changing the agent, environment or senders updates the channel in place. Changing the channel, a create-only input or a secret's variable replaces the channel, and the plan says so. `--rotate-secrets` reads the secrets again and replaces each channel. A removed file is revoked with `--prune`.

`checkfu-lock.json` records each channel's ID, the vault credential holding its token, and the names of the variables its secrets came from, never the secrets themselves. A lock that records a channel is written as version 2, which older CLIs refuse.

Config changes: none
