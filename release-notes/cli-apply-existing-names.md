# `checkfu apply` without a lockfile names what already exists

Without a `checkfu-lock.json`, `apply` creates every resource in the files. It now says first, also with `--dry-run`, which of them the workspace already has under the same name (for a webhook, the same URL), with their IDs, and how to change those instead. It still applies, and standard output does not change.

Config changes: none.
