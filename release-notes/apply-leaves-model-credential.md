# `checkfu apply` works for Agents that run on a saved model key

When the deployment has no key for a model's provider, the API gives a new Agent the workspace's saved key. `checkfu apply` now accepts that for a file without `model.provider_credential_id`, and the plan names the key in use. `provider_credential_id: null` in a file now applies and stands for the deployment's own key. Taking the line out of a file keeps the Agent's key.

A changed credential no longer stops an apply whose file does not name one. It does not stop `--prune` from archiving the Agent when that file is gone either. Once a file that names one, or says `null`, has been applied, a changed credential still stops the next apply with `Remote configuration changed`.

Breaking: for an Agent on a saved key that its file does not name, the next apply changes the entry in `checkfu-lock.json` once, and an older `checkfu` command that reads the new entry stops with `Remote configuration changed`. Upgrade the command everywhere the project is applied, then apply and commit the lock file.

Config changes: none
