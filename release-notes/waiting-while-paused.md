# Sessions wake less often while their workspace is paused

A Session with a waiting message woke every 30 seconds for as long as its workspace was paused. It now looks again after as long as the message has already waited: at least 30 seconds and at most 5 minutes. After you resume the workspace, a waiting message can therefore start up to 5 minutes later. New messages still start at once.

Config changes: none
