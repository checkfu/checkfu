# A misspelled field in a batch prompt is refused

Breaking: `POST /v1/runs/batch` answers `400` when the prompt reads a field that no item has, such as `{{trigger.item.ordr}}` for items with an `order`. The message names the field. Until now each item was sent and paid for with empty text in that place. Correct the name, leave it out, or send the field as null. This also holds for an optional field that no item of the request has.

A request with such a prompt that was first sent before the update gets the `400` when it is sent again with the same `Idempotency-Key`, not its run. The run is still there: read it by its ID, or find it with `GET /v1/automation_runs`.

A field that only some items have, a field that is null, and a prompt that reads no item are accepted as before. Automations that are already saved still load, run and are archived as before.

Config changes: none.
