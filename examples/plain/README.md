# Plain assistant

Ask the assistant to summarize a passage. Replies only keeps the session free of workspace tools.

From this directory, check that `gpt-6.2-sol` is available with `checkfu models list`. If needed, set `model` in `agents/agent.yaml` to an available ID.

```sh
checkfu apply . --dry-run
checkfu apply . --yes
checkfu apply . --dry-run
```

The final preview should report an unchanged agent. Keep the lockfile for future edits.
