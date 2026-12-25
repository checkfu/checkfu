# Ctrl-C stops a self-hosted runner cleanly while it removes an earlier runner's machines

After a runner was killed, the next one with other `--mount` folders first removes the machines that were left. Ctrl-C during that time now stops the runner as it does later: it removes its machines, says so, and ends with exit code 0. Before, it ended with 130 and could leave machines behind.

Config changes: none.
