# Shell

Start a session and ask which tools are installed. Bash can also read and change files. Use an isolated environment with only the access the task needs.

From this directory, check that `gpt-6.2-sol` is available with `checkfu models list`. If needed, set `model` in `agents/agent.yaml` to an available ID.

```sh
checkfu apply . --dry-run
checkfu apply . --yes
checkfu apply . --dry-run
```

The final preview should report an unchanged agent. Keep the lockfile for future edits.
