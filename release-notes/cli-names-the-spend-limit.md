# The CLI names the limit that stopped a run

When a budget or a spend limit stops a run, `checkfu run`, `checkfu sessions wait` and the other commands that wait for a run now say which one it was. For a budget and for the session's own limit they also give the command that lets the session go on. The exit code stays 1.

Integer options that can be cleared now accept `null`, for example `checkfu sessions update --session-id ID --model-spend-limit-micro-usd null`.

Config changes: none
