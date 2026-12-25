# Link a chat account with a pairing code

`POST /v1/inbound_channels/{channel_id}/pairing_codes` makes a code for Vaults, and whoever sends it to the Channel's bot as a direct message is linked to them, as creating an identity would, without you knowing their ID on the platform. The bot confirms it, the Agent never sees the message, and the Channel's event for it has `paired: true`. The code is in that answer only. It works once and for 10 minutes, or for `expires_in_seconds` up to an hour. A code written in a room, or within a longer message, stops working. After five wrong codes from one sender, or 1,000 on the Channel, within an hour, codes are paused for the rest of it: a direct message that looks like a code is dropped, and the bot tells its sender once when to try again. Other messages go on as before.

Codes are offered on Channels whose platform proves who wrote a direct message: Facebook Messenger, Google Chat, LINE, Microsoft Teams, Slack, Telegram and WhatsApp. A Channel with `sender_vaults` takes none. A catalog entry's `channel.pairing_codes` says whether its Channels take them.

In the Dashboard, a Channel's page makes a code under **Link a person's account**: tick the Vaults, then copy the code. It is shown until you close it.

The audit log has two new actions: `channel_pairing_code.created` names who made a code, its Vaults and when it expires, never the code; `channel_identity.created` names the account and its Vaults, whether it was linked by a code or through the API.

Config changes: none
