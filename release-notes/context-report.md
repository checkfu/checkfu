# See how full a session's context is

A `session.status_idle` event now carries `context`: `used_tokens`, the size of the turn's last model request with its reply, and `compacted`, true when the conversation's older part was replaced by a summary during the turn. Compare `used_tokens` with the model's `context_window` from `GET /v1/models`. Clients had to add up token counts themselves, and nothing said that a compaction had run. `GET /v1/capabilities` names this `context_report`.

Config changes: none
