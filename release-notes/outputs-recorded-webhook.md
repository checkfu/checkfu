# The session.outputs_recorded webhook is sent again

A webhook subscribed to `session.outputs_recorded` now receives one event for each turn whose outputs Checkfu records, whether files were saved or skipped. The event had been accepted in subscriptions and described in the docs, but was not sent.

The event is stored together with the record and sent from the session's outbox, like `session.status_idled`. If Checkfu stops before it is sent, or the send fails, it is sent again until it is delivered.

Config changes: none
