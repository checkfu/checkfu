# Four refusals say what to do next

- Work sent to an archived session is refused with the code `resource_archived`, the session's id in `resource_id`, and the text `Session <id> is archived. Create a new session to go on.` Before, the text said the session was terminated and there was no code. The status is still `409`. A session that a terminal error ended still says it is terminated.
- A `404` for an agent names the agent's id.
- A `400` for a model that is not supported points to `GET /v1/models`.
- A `429` that knows its wait says it in the text as well as in `Retry-After`, such as `Try again in 60 seconds.`

Programs that compare these texts need a change; read `error.code` and `Retry-After` instead.

Config changes: none.
