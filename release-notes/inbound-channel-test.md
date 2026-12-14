# Test an inbound channel's agent without posting

`POST /v1/inbound_channels/{channel_id}/test` answers a message as the channel would, in a new session with the channel's agent, environment, vaults and resources, and returns the run with the reply text. Nothing is posted to the chat.

Config changes: none
