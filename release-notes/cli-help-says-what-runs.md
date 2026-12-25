# CLI help and the missing-Worker hint say what the commands do

- `checkfu run --help` says that `--model` with `--session` changes the session's model for later turns too.
- `checkfu logout --help` says that logout revokes a saved browser grant before it forgets the saved connection.
- When `checkfu deploy` finds that a stage's Worker is gone, its hint says that `checkfu destroy --stage <name>` removes what is left of the deployment, including its data.

Config changes: none
