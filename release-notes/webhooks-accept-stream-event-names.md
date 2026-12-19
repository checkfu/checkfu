# Webhooks and platform triggers accept the event stream's session names

A webhook's `event_types` now accepts `session.status_idle` and `session.status_running`, the names a Session's event stream uses, as the same moments as `session.status_idled` and `session.status_run_started`. An Automation platform trigger accepts `session.status_idle` the same way. Deliveries and saved webhooks keep the names they carried before.

Config changes: none
