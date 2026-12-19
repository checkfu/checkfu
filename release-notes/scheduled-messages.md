# Schedule a message for later on a session

A `user.message` sent with `scheduled_for`, a time up to 30 days ahead, is held by the session and sent at that time by the session's own alarm. It starts a turn, or queues behind the running one, with no Automation involved. Until then it is listed by `GET /v1/sessions/{id}/inputs` with its `scheduled_for`, and `DELETE /v1/sessions/{id}/inputs/{input_id}` cancels it; a scheduled message was never an event, so cancelling it publishes no `user.message_cancelled`. A session holds at most 32 scheduled messages. The message receipt and the inputs list carry `scheduled_for`, which is null for a message sent now.

Config changes: none. Session storage gains a `scheduled_inputs` table (migration 18).
