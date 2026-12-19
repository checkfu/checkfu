# A queued message taken back leaves a user.message_cancelled event

`DELETE /v1/sessions/{id}/inputs/{input_id}` now appends a `user.message_cancelled` event, and open streams receive it. Its `cancelled_event_id` names the queued `user.message`, which is gone from the log. Before, a stream that had already delivered the message heard nothing, so its followers kept a message the event list no longer had. SDKs older than this one read the new event as `unknown_event` when they allow unknown event types.

Config changes: none
