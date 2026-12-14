# Inbound channels keep an event log

`GET /v1/inbound_channels/{channel_id}/events` lists what happened to a channel's verified deliveries, newest first: received, deduplicated, ignored, replied or failed, with a reason where there is one. Events are kept for 14 days and never carry message content.

Config changes: none
