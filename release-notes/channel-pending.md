# Slack channels can be created before their app exists

`POST /v1/inbound_channels` takes only `type`, `agent_id` and `environment_id` (with senders and session inputs) for a channel whose catalog entry answers `channel.create_without_credential: true`, which Slack does. The channel is created with `registration.status: "pending"`, and its `setup` carries the app manifest pointing at its `receiver_url`, with a `create_url` that makes the app. While pending it answers only Slack's URL verification and refuses every other delivery, button press and test. `POST /v1/inbound_channels/{channel_id}` with `credential` and `signing_secret` finishes it: the bot token is checked as create checks it and the channel becomes active. Without `application_id`, the application of the first signed delivery whose team and bot match is bound. A pending channel that is not finished within 24 hours is deleted. Pending channels have no `bot_user_id` until they are finished.

Config changes: none
