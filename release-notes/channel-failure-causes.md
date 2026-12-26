# A channel's log says when a turn failed, and why a message was dropped

`replied` in a channel's event log now means that the agent answered. These are `failed` events with a reason of their own, and send the `inbound_channel.delivery_failed` webhook with it:

- `turn_failed`: the turn failed, reached a limit or was stopped before it finished, by a restart or because its Session was archived. The event has the `session_id`, where the cause is. It was logged as `replied`, because the person in the chat got a notice. What the person reads does not change.
- `agent_archived` and `workspace_paused`: the message started nothing for that cause. Both were `session_unavailable`.
- `not_in_conversation`: Slack refused the message because the bot is not in the chat. It was `reply_refused`.

A Slack token that was revoked, has expired or belongs to a deleted user is now reported as `credential_unavailable`, not `reply_refused`.

Breaking: a failed turn now sends the `inbound_channel.delivery_failed` webhook, which it did not before, so an endpoint that takes this event gets more of them. The `checkfu` command and the TypeScript Effect client of earlier releases do not know the new reasons and fail to read a page of `GET /v1/inbound_channels/{channel_id}/events` that has one. Such an event stays for up to 14 days. Upgrade both together with the server. From this release on they accept a reason they do not know. The Promise client, the Python client and the SDK's webhook signature check take any reason.

Config changes: none
