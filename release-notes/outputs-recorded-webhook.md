# The session.outputs_recorded webhook is sent again

A webhook subscribed to `session.outputs_recorded` now receives one event for each turn whose outputs Checkfu records, whether files were saved or skipped. The event had been accepted in subscriptions and described in the docs, but was not sent.

Config changes: none
