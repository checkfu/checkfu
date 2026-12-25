# `checkfu apply` without its lockfile does not create a second set of resources

Without a `checkfu-lock.json`, `apply` stops with exit code 2, before it changes anything, when the workspace already has a resource of the same kind and name (for a webhook, the same URL). It names each one with its ID and says what to do. With `--dry-run` these rows are `blocked`, and the exit code stays 0. When it cannot read what exists, because of a timeout, a `429` or a server error, it stops too.

With `--force`, it creates them beside the existing ones and says on standard error how many.

Breaking: a first `checkfu apply` into a workspace that already has resources of the same names used to create new ones and now exits 2. If a CI job applies a project, commit its `checkfu-lock.json` first. Pass `--force` only where you want new resources each time the lockfile is missing.

Config changes: none.
