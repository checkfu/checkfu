# Turn per-sender Vaults and connect links on or off on a live Channel

`POST /v1/inbound_channels/{channel_id}` now takes `sender_vaults` and `connection_requests`, so a Channel made without them no longer has to be created again. `null` turns either off.

- Turning `sender_vaults` on gives a sender without an identity a Vault with their next direct message, and a new Session that holds it. A sender who is already linked keeps their identity and Vaults.
- Turning it off keeps the Vaults and identities already made. Those senders count as linked, so they stay admitted if you then set `senders` to `linked`. Delete the identities you do not want first.
- Turning `connection_requests` on gives the `request_connection` tool to Sessions opened from then on. Turning it off stops links from open Sessions too.

As on creation, `sender_vaults` cannot be combined with `senders: { "type": "linked" }`.

Config changes: none
