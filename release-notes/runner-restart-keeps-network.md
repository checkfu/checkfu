# A self-hosted machine keeps its network when its runner is killed and started again

When `checkfu runner` is killed, its containers keep running. The next runner with the same `--runner-id` and the same `--mount` folders now connects such a container to its egress proxy again before the session's next command. Git, package installs and other requests work, and unsaved files stay. The environment's current networking applies from the first request on. An error of the runner no longer prints the proxy address of a session's container.

With other `--mount` folders the runner removes the container, and the session continues in a new one with the files of its last save.

Two cases still have no network after a runner was killed:

- The container was started by an earlier version of the runner. Remove the container: the session continues in a new one, with the files of its last save.
- You run with your own `--network` and without `--proxy-port`. The proxy then listens on another port after each start. Set `--proxy-port` to a fixed port.

Config changes: none.
