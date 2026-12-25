# The audit log records an identity that a channel makes for a new sender

A channel with `sender_vaults: { "type": "create" }` links a sender's first direct message to a Vault of their own. The audit log now records that link as `channel_identity.created`, with the channel, the sender and the Vault, once for each identity made, next to the `vault.created` record it already had. Identities linked through the API or with a pairing code are recorded as before.

Config changes: none.
