# A restarted self-hosted runner no longer loses the next command

When `checkfu runner` stopped, the request for work it had left waiting could still take a command for up to 25 seconds. That command failed 30 seconds later with "The runner stopped reporting on this work, so it may or may not have run." A runner stopped with Ctrl-C or SIGTERM now tells Checkfu that it stops, so new work waits for the next runner. Update the API and the runner to get this; an older version of either works with the other as before.

A runner of your own can say the same with `stopping: true` in `POST /v1/environments/{environment_id}/work/heartbeat`. A runner that is killed or crashes cannot say it, and may still lose a command this way.

Config changes: none
