# Link a chat account with a pairing code

`POST /v1/inbound_channels/{channel_id}/pairing_codes` makes a code for Vaults, and whoever sends it to the Channel's bot as a direct message is linked to them, as creating an identity would, without you knowing their ID on the platform. The bot confirms it, the Agent never sees the message, and the Channel's events record it with the outcome `paired`. The code is in that answer only. It works once and for 10 minutes, or for `expires_in_seconds` up to an hour. A code written in a room, or within a longer message, stops working. Five wrong codes from one sender, or 50 on the Channel, stop codes from being read for the rest of the hour; other messages go on as before.

Codes are offered on Channels whose platform proves who wrote a direct message: Facebook Messenger, Google Chat, Instagram, LINE, Microsoft Teams, Slack, Telegram, Viber and WhatsApp. A Channel with `sender_vaults` takes none.

Config changes: none
