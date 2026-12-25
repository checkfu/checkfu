# `checkfu apply` and `checkfu channels` show why the API refused a channel

When the API refuses to create or finish a channel, the command prints the API's message with what to do next, exits with the code of that refusal (4 for not found, 5 for a conflict, 6 for a permission), and removes the bot token it had just stored. This held only for a 400. For other refusals, such as a channel file that names an archived agent, the command printed "Check inbound channels for credential … before retrying" and left the token in the vault, one more on every run.

A reply that never arrives, or a 5xx, is handled as before: the command looks for the channel and keeps the token unless it can prove nothing uses it.

Config changes: none
