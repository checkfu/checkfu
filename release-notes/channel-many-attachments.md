# Slow files no longer hold a channel for minutes

When a message carries several files that the chat platform does not deliver in time, the channel waits for one of them and gives each of the others 5 seconds. Before, each could take a minute, and the channel's other messages and replies waited for up to nine minutes. Files that can be read are still delivered.

Config changes: none
