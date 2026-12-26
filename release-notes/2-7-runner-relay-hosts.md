# A runner's --allowed-hosts also covers requests relayed through Checkfu

`checkfu runner --allowed-hosts` and a `limited` environment's `allowed_hosts` hold for every host a session's machine asks for, also when the runner passes the request through Checkfu, as it does for `git` with GitHub. A host that is not listed answers 403. Saving and restoring `/workspace` needs no entry.

Breaking: a runner started with `--allowed-hosts` needs `github.com` in the list for sessions that clone, fetch or push, and `api.github.com` for `gh` and the GitHub API. With an empty list, sessions still start, but without their repositories.

Config changes: none
