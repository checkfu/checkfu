# Pausing a webhook is in the audit log

Pausing or resuming a webhook now adds a `webhook.updated` record with its status before and after. A repeated call that changes nothing adds none.

The webhook docs now say what happens to events while a webhook is off and how to catch up, that a second secret rotation within 24 hours answers `409`, and how to receive webhooks in Python.

Config changes: none.
