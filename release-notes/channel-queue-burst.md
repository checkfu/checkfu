# Channels: a burst of messages is no longer refused

A channel now holds up to 128 messages that wait for their Session, 32 of them in one conversation. Before, it held 32 and 8 and answered the next one with `429`. GitHub does not send a refused comment again, so the Agent never got the ninth comment that waited on one issue.

Past the new limits a message is still refused with `429` and recorded as `queue_full` in the channel's event log.

Config changes: none
