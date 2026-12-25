# Sessions wake less often while their workspace is paused

A Session with a waiting message woke every 30 seconds for as long as its workspace was paused. The longer the message has waited, the longer the Session now waits before it looks again: 30 seconds during the first 5 minutes, then a tenth of the time the message has waited, up to 2 minutes. After you resume a workspace that was paused for long, a waiting message can therefore take up to 2 minutes to start. New messages still start at once.

Config changes: none
