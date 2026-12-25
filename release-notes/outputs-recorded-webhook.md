# The session.outputs_recorded webhook is sent again

A webhook subscribed to `session.outputs_recorded` now receives one event for each turn whose outputs Checkfu records, whether files were saved or skipped. The event had been accepted in subscriptions and described in the docs, but was not sent.

The event is sent after the record is stored. If Checkfu stops between the two, that turn's event is not sent; the session outputs endpoint still returns the record.

Config changes: none
