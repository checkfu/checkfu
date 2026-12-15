# Slack app manifests, channel requirements and more automatic registration

A Slack channel's `setup` now carries `manifest`: an app manifest named for the agent whose event and interactivity request URLs are the channel's `receiver_url`, with the bot scopes its messages, replies, files, typing and buttons use, and a `create_url` that opens Slack's create-from-manifest page. Retrieving a catalog entry that is a channel answers with `channel`: the fields `POST /v1/inbound_channels` needs beside the credential, the catalog credential the bot token is stored as, whether registration is automatic, whether a manifest, buttons and typing exist, and the vendor's steps with `{events_url}`. Creating a Discord channel now sets the application's Interactions Endpoint URL after the channel can answer Discord's PING, and creating a LINE channel sets its webhook URL.

Config changes: none
