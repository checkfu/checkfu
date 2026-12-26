# `checkfu apply` names the next step more often

- When an Agent was edited outside git, `apply` blocks that Agent and no longer blocks the budget and the webhook that name it. It used to ask for a new budget in another file.
- For a Memory Store or a Vault whose file was removed, `apply` prints the `checkfu memory-stores archive` or `checkfu vaults archive` command to run before `--prune`.
- `token_env` in a channel file asks for the name of an environment variable in words, not with a pattern.
- A Markdown resource without its `---` lines says how the file starts.
- In a folder without resources, `apply .` puts the folder's name in quotes.

Config changes: none
