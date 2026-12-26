# A channel's log keeps the line of every reply

When a restart came between the end of a reply and its line in the channel's log, the line was lost, or a reply that was cut off was logged twice. The end and its line are now stored together.

The `inbound_channel.delivery_failed` webhook is stored with them and sent after that (note "A channel's webhook events survive a restart").

Config changes: none
