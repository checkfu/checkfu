# A self-hosted runner recovers its network after Docker restarts, and says more when something is wrong

- **Docker restarted.** Sessions started afterwards reach the network again. Before, they had no network until you restarted the runner.
- **Docker is not running.** The runner prints "Docker does not answer on the runner's machine" with the session's ID. The session usually reads that its call may not have finished, or that its machine stopped answering. Before, Docker's error looked like the command's own output.
- **The runner key was replaced or revoked.** The runner still ends, and now says to export the current key and start it again.
- **The machine was suspended, or lost its connection.** The runner says how many commands Checkfu no longer waits for.
- **A second runner with the same name on one machine** does not start, and says to stop the first or to use `--runner-id`. Before, it took away the network of the first runner's sessions. This check does not cover runners started with `--network`, or a second runner started after Docker restarted and before the first has its network again.
- **A session's container is not on this machine.** The runner says so once, and that another machine may use the same `--runner-id`.

Config changes: none.
