# A self-hosted runner can say that it stops

`POST /v1/environments/{environment_id}/work/heartbeat` takes an optional `stopping`. With `true`, the request for work this runner left waiting takes nothing more, so new work waits for the next runner. A runner that does not send it works as before.

Config changes: none
