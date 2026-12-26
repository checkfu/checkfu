# An agent can set its turns' time limit, a stream idle timeout and a limit of identical tool calls

`POST /v1/agents` and `POST /v1/agents/{agent_id}` accept three limits that each session of the agent takes from its pinned agent version. On update, `null` removes each one.

- `turn_timeout_seconds` (30 to 43,200, which is 12 hours): how long each turn may run, in place of the deployment's turn limit. A turn that runs past it ends the way a turn past the deployment's limit does.
- `stream_idle_timeout_seconds` (5 to 600): a model request that sends nothing for that long is ended. The turn moves to a backup model or asks once more, and fails with a `session.error` of type `model_stream_idle` when that does not help (note "A model that sends nothing is tried again before the turn fails"). One answer can therefore take twice the timeout, and up to five times with three backups.
- `max_identical_tool_calls` (2 to 100): once the model makes the same tool call, with the same arguments and the same result, that many times in a row in one turn, the turn ends with stop reason `refusal` and no further model request.

Tenant migration 31 adds the three columns.

Config changes: none
