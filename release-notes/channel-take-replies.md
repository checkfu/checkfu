# Post a scheduled report as a Slack thread people can answer

An Agent can pass `take_replies: true` to `send_channel_message` when its `agent_toolset` allows it. In Slack the message starts a new thread, and replies in that thread go to the Session that sent it, so a daily report gets one thread and one Session a day. Each reply names the person who wrote it as the message's `actor`. Whoever may write to the Channel can then direct that Session with everything it holds, so a Session that may hold one person's conversation or credentials cannot take replies: one that a Channel conversation, a member's key or a fork opened, or one opened by API with Vaults or credentials. A Session of an Automation can. On other platforms the call is refused and nothing is sent. The approval summary says when a message takes its replies.

Existing Slack Channels now also answer when the bot is mentioned in a room their app is subscribed to, in a thread under the message that mentioned it. Each answer is a turn of the Agent and spends as one. To limit who can start one, set `senders`. Mentions from another app or workspace, or in a room shared with another organization, are ignored.

Config changes: an entry for `send_channel_message` in the `configs` of `agent_toolset` takes `take_replies`, off by default.
