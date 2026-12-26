# Post a scheduled report as a Slack thread people can answer

An Agent can pass `take_replies: true` to `send_channel_message` when its `agent_toolset` allows it. In Slack the message starts a new thread, and replies in that thread go to the Session that sent it, so a daily report gets one thread and one Session a day. In a room a reply reaches it when it mentions the bot. Each reply names the person who wrote it as the message's `actor`, and one that names nobody is ignored. It joins a running turn only when that turn is the same person's, and otherwise waits for a turn of its own.

Whoever may write to the Channel can then direct that Session with everything it holds. So the call is refused, and nothing is sent, when the turn has an `actor` or the Session may hold one person's conversation or credentials: one that a Channel conversation, a member's key or a fork opened, or one opened by API with Vaults or credentials. A Session of an Automation can take replies. On other platforms the call is refused. The approval summary says when a message takes its replies.

Slack Channels now also answer when the bot is mentioned in a room their app is subscribed to, in a thread under the message that mentioned it. Each answer is a turn of the Agent and spends as one. To turn this off, unsubscribe the Slack app from `app_mention` events; to limit who can start one, set `senders`. Mentions from another app or workspace, or in a room shared with another organization, are ignored.

When a Channel does not answer a send, the Agent and `POST /v1/inbound_channels/{channel_id}/conversations/{conversation_id}/messages` now say that the message may have been posted.

Breaking: a Slack Channel now answers when its bot is mentioned in a room, where it ignored the mention. Each answer is a turn that can cost money. This concerns Slack apps that are subscribed to `app_mention` events. To keep the old behavior, remove that event from the subscriptions of the Slack app; to answer only some people, set `senders` on the Channel.

Config changes: an entry for `send_channel_message` in the `configs` of `agent_toolset` takes `take_replies`, off by default.
