# A Session whose self-hosted runner stopped is no longer shown as working

When the runner that has a Session's machine has not called for more than 45 seconds, reading the Session answers `machine.state: "unknown"` with `runner_seen_at`, the time of its last call. Such a machine does not keep `settled` at `false`, so `checkfu sessions wait` ends when the Session itself has nothing left to do. A background process can still run on the runner's machine: start the runner again to reach it.

Config changes: none.
