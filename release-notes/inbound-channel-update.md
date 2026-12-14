# Inbound channels can be updated

`POST /v1/inbound_channels/{channel_id}` changes a channel's agent, environment or admitted senders without revoking it. After the agent or environment changes, each conversation's next message opens a new session with them.

Config changes: none
