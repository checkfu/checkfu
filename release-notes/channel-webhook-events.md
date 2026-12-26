# A channel's webhook events survive a restart

A restart, or a failure while the workspace's webhooks were read, could lose an `inbound_channel.delivery_failed` or `inbound_channel.identity_created` event. The channel now stores the event together with what it reports and tries again until the webhooks have taken it, for up to 24 hours. An event it then gives up leaves a line in the operator's log. Deleting the channel or its workspace also removes the events that still wait.

An event may leave about two seconds later than before. Its ID and contents are unchanged.

Config changes: none
