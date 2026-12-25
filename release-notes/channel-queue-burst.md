# Channels: a burst of messages is no longer refused

A channel now holds up to 128 messages that wait for their Session, 32 of them in one conversation. Before, it held 32 and 8 and answered the next one with `429`. GitHub does not send a refused comment again, so the Agent never got the ninth comment that waited on one issue.

Past the new limits a message is still refused with `429` and recorded as `queue_full` in the channel's event log.

- **Waiting messages can expire:** each one was already answered with `200`. When a Session takes nothing for 10 minutes, all that wait in its conversation end as `message_expired`, now up to 32. The event log and the `inbound_channel.delivery_failed` webhook say so; the person in the chat is not told.
- **A burst can cost more:** messages in many conversations can start up to 128 paid turns, one after the other, where it was 32. Budgets, the channel's `senders` and the limit on running Sessions still hold them.

Config changes: none
