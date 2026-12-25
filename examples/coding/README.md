# Coding

When starting a session, mount your repository under /workspace. Ask the agent to trace a failing test, make a focused change and run the test again. Review the diff before committing.

From this directory, check that `gpt-6.2-sol` is available with `checkfu models list`. If needed, set `model` in `agents/agent.yaml` to an available ID.

```sh
checkfu apply . --dry-run
checkfu apply . --yes
checkfu apply . --dry-run
```

The final preview should report an unchanged agent. Keep the lockfile for future edits.
