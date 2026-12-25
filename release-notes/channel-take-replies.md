# Post a scheduled report as a thread people can answer

An Agent can now pass `take_replies: true` to `send_channel_message`. In Slack the message starts a new thread, and replies in that thread go to the Session that sent it, so a daily report gets one thread and one Session a day. On platforms without such threads the conversation's next messages go to that Session. A Session that itself started from a channel conversation cannot take the replies of another. The approval summary says when a message takes its replies.

A Slack channel now also answers when the bot is mentioned in a room, in a thread under the message that mentioned it. Mentions from another app or workspace, or in a room shared with another organization, are ignored.

Config changes: none
