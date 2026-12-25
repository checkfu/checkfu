# A self-hosted machine keeps its network when its runner is killed and started again

When `checkfu runner` is killed, its containers keep running. The next runner with the same `--runner-id` now connects such a container to its egress proxy again before the session's next command, so git, package installs and other requests work and unsaved files stay. A container started by an earlier version of the runner is not reconnected: remove it once, and its session continues in a new one with the files of its last save.

Config changes: none. With your own `--network`, set `--proxy-port` to a fixed port to get the same.
