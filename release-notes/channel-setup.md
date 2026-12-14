# Create a chat channel with fewer ids and steps

Creating an inbound channel now reads what the vendor's credential check already answers: a Slack channel's `team_id` from `auth.test`, a Telegram, LINE or Messenger channel's `identity_id` from its bot check, and a Discord channel's `space` and public key from the bot token's application. A Telegram channel created without `signing_secret` gets a secret made for it and its webhook registered with `setWebhook`, and revoking it calls `deleteWebhook`. Every channel now answers with an absolute `receiver_url`, a `registration` status, and a `setup` block with the vendor's remaining steps and the values to paste.

Config changes: none
