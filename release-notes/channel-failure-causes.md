# A channel's log says when a turn failed, and why a message was dropped

`replied` in a channel's event log now means that the agent answered. These are `failed` events with a reason of their own, and send the `inbound_channel.delivery_failed` webhook with it:

- `turn_failed`: the turn failed, reached a limit or was stopped before it finished, by a restart or because its Session was archived. The event has the `session_id`, where the cause is.
- `agent_archived` and `workspace_paused`: the message started nothing for that cause. Both were `session_unavailable`.
- `message_too_long`: a message of more than 16,384 characters from a sender the channel admits. It starts nothing. The event names the sender, and the webhook event is not repeated when the platform delivers the message again. On Discord the person is told that the message is too long. On other platforms the person in the chat gets no message, and the platform gets the same HTTP answer as before. A long message from a sender the channel does not admit is logged as `ignored` with `sender_not_admitted`, like any other of theirs.

Breaking: a failed turn and a message that is too long now send the `inbound_channel.delivery_failed` webhook, which they did not before, so an endpoint that takes this event gets more of them. The `checkfu` command and the TypeScript Effect client of earlier releases do not know the reasons `turn_failed`, `agent_archived`, `workspace_paused` and `message_too_long` and fail to read a page of `GET /v1/inbound_channels/{channel_id}/events` that has one. Such an event stays for up to 14 days. Upgrade both right after the server. From this release on they accept a reason they do not know. The Promise client, the Python client and the SDK's webhook signature check take any reason.

Config changes: none
