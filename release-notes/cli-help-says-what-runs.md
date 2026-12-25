# CLI help, the missing-Worker hint, destroy and /interrupt say what happens

- When `checkfu deploy` finds that a stage's Worker is gone, its hint starts with the harmless steps: check the Cloudflare account and the stage, run the deploy again, or deploy a new stage. `checkfu destroy --stage <name>` comes last, with what it does: it removes what is left of the deployment and deletes its data for good.
- `checkfu destroy` prints the stage, its URL and the Cloudflare account it removes, and that all of its data is deleted for good, before it asks or acts.
- `/interrupt` in `checkfu sessions connect` while no turn runs says so: nothing was stopped, and a command left running in the background will not start a turn.
- `checkfu run --help` says that `--model` with `--session` changes the session's model for later turns too.
- `checkfu logout --help` says that logout revokes a saved browser grant before it forgets the saved connection.

Config changes: none
