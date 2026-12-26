# `checkfu apply` works for Agents that run on a saved model key

When the deployment has no key for a model's provider, the API gives a new Agent the workspace's saved key. `checkfu apply` now accepts that for a file without `model.provider_credential_id`, and the plan names the key in use. `provider_credential_id: null` in a file now applies and stands for the deployment's own key. Taking the line out of a file keeps the Agent's key.

A changed credential no longer stops an apply whose file does not name one. It does not stop `--prune` from archiving the Agent when that file is gone either. Once a file that names one, or says `null`, has been applied, a changed credential still stops the next apply with `Remote configuration changed`.

For an Agent on a saved key that its file does not name, the entry in `checkfu-lock.json` changes once, at the next apply. Commit it. An older CLI that reads the new entry stops with `Remote configuration changed`, so upgrade the CLI everywhere the project is applied.

Config changes: none
