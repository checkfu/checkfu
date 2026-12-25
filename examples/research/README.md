# Research

Use a deployment with web tools configured and a session environment that allows unrestricted networking for search. Ask for a comparison with linked sources.

From this directory, check that `gpt-6.2-sol` is available with `checkfu models list`. If needed, set `model` in `agents/agent.yaml` to an available ID.

```sh
checkfu apply . --dry-run
checkfu apply . --yes
checkfu apply . --dry-run
```

The final preview should report an unchanged agent. Keep the lockfile for future edits.
