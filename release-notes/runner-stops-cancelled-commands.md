# A self-hosted runner stops cancelled commands inside the machine

Cancelling a command on `checkfu runner` now ends it, and everything it started in its process group, inside the container. Ending `docker exec` left the command running there while Checkfu reported it stopped.

- A session's allowed hosts stay in force until its container is gone. They were dropped first, so a process still alive during removal could reach any public host the runner allows.
- A command whose own error output reads like Docker's "No such container" keeps its exit code. The runner now asks Docker before it reports a machine as missing.

Config changes: none
