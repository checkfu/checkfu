# A chat goes on after its Session was archived or deleted

When a conversation's Session is archived or deleted, the next message from the chat opens a new Session, as a released `key` does. The new Session knows nothing of the earlier one, and starts its own `default_model_spend_limit_micro_usd`. A Session that a spend limit or budget stopped is not replaced. Archiving a Session starts the conversation anew; to keep a person out, use the channel's `senders`.

A message is handed to one Session only. When that Session is deleted before the channel knows whether it took the message, the message is not sent again. The channel's event log shows `session_unavailable` with the `session_id`, and the person's next message opens a new Session.

`session_unavailable` also names the Session when a failed turn ended it. Archive that Session to let the chat start a new one.

Config changes: none
