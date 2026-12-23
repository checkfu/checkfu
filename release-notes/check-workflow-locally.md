# `checkfu apply` checks a workflow's steps before it changes anything

A workflow whose `start` or `then` named a missing step passed `checkfu apply --dry-run`. The real apply then stopped partway, after creating the agents it uses. Both now report every such problem, with the file name, before anything is written.

Config changes: none
