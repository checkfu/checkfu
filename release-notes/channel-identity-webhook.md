# A webhook says when a chat sender is linked

Subscribe a webhook to `inbound_channel.identity_created` to hear when a sender on a channel gets an identity: by typing a pairing code, through `POST /v1/inbound_channels/{channel_id}/identities`, or because the channel gives each sender a Vault of their own. An app that shows a pairing code can then say that the account is linked, without asking again and again.

The event's `id` is the channel and `identity_id` is the new identity. It does not carry the sender's ID; `GET /v1/inbound_channels/{channel_id}/identities` has it. Linking the same sender again, after the identity was deleted, sends a new event.

A webhook that subscribes to `*` receives it too. The webhook helper of an older TypeScript SDK returns it with its `data` as sent.

Config changes: none
