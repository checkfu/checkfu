# A misspelled field in a batch prompt is refused

Breaking: `POST /v1/runs/batch` answers `400` when the prompt reads a field that no item has, such as `{{trigger.item.ordr}}` for items with an `order`. The message names the field. Until now each item was sent and paid for with empty text in that place. Correct the name or leave it out.

A field that only some items have, a field that is null, and a prompt that reads no item are accepted as before. Automations that are already saved still load, run and are archived as before.

Config changes: none.
