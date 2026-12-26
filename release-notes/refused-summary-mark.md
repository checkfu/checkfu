# A turn says it summarized the conversation only when it did

`context.compacted` in `session.status_idle` is `true` when a summary replaced the older part of the conversation during the turn and the turn went on after it. It is `false` when the summary could not be written, for example because the model's provider refused it: the conversation is then as it was.

Config changes: none
