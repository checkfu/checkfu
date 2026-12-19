# A mounted repository can be cloned with more history

A `github_repository` resource takes `depth`: omitted keeps today's one-commit clone, `0` clones the whole history, and a positive number clones that many commits, so `git log`, blame and merge-base work when an agent needs them.

Config changes: none
