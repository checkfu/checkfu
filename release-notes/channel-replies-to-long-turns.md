# A chat channel answers every turn, however it ends

- A reply is now sent when its turn ends, up to 24 hours after the message. It was dropped without a trace when the turn took more than 10 minutes, or 60 on Discord.
- **Approve** and **Deny** buttons work for the same 24 hours. After 10 minutes a press was answered "This request was already answered." while the turn still waited. On Discord the buttons are posted only when the turn starts to wait within 14 minutes of the message; after that the conversation gets a text notice, and the call is answered with `user.tool_confirmation` on the session.
- When a turn fails or reaches a limit before it answers, the conversation gets a short notice. It got nothing. An interrupted turn posts no notice.
- A message still gets its answer when the channel loses the session's receipt for it.
- A reply whose send was cut off is reported as `reply_unconfirmed` and is not sent again. It was not reported.
- A reply that is dropped after 24 hours is in the channel's event log and sends `inbound_channel.delivery_failed`, both with the reason `message_expired`.

Config changes: none.
