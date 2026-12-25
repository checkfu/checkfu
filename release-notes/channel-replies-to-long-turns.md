# A chat channel answers every turn, however it ends

- A reply is now sent when its turn ends, up to 24 hours after the message. It was dropped without a trace when the turn took more than 10 minutes, or 60 on Discord.
- **Approve** and **Deny** buttons work for the same 24 hours. After 10 minutes a press was answered "This request was already answered." while the turn still waited.
- When a turn fails or reaches a limit before it answers, the conversation gets a short notice. It got nothing.
- A reply that is dropped after 24 hours is in the channel's event log and sends `inbound_channel.delivery_failed`, both with the reason `message_expired`.

Config changes: none.
