# A channel's log keeps the line of every reply

When a restart came between the end of a reply and its line in the channel's log, the line was lost, or a reply that was cut off was logged twice. The end and its line are now stored together.

The `inbound_channel.delivery_failed` webhook is sent after that. A restart in the short time between them loses the event, though the line is in the log. For a refused reply, and one given up after its last try, this was so before. For a reply that was cut off, expired or lost its credential, and for a failed approval request, the event was sent first, and such a restart sent it again under the same ID. No message or answer is lost by this.

Config changes: none
