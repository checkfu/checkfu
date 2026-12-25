# Hand a waiting message to the running turn

`POST /v1/sessions/{session_id}/inputs/{input_id}/steer` takes a message that waits behind the running turn and hands it to that turn, which reads it before its next model call. Until now the message had to be cancelled and sent again with `while_running: "steer"`.

- The message keeps its sender. The other waiting messages keep their turns, so the run IDs their callers hold stay valid. The message's own turn number is skipped when no other message shares it, and its run ID reads as the run that holds the message.
- The answer is `409`, and the message stays queued, when no running turn can still read it, when the running turn is another `actor`'s, or when the message has images or its run set `output_schema`, `verify` or a spend limit. It is `404` once the message joined a turn.
- An API key with `sessions:write` can call it, as for cancelling a message. A session token cannot.
- The event log gets `user.message_steered` with `steered_event_id` and `turn`, so every open stream learns that the message no longer waits.
- If the session restarts during the hand-over, the message may be read twice, never lost.
- `runWithLocalTools` follows its own message into the turn it was handed to.

Config changes: none.
