# Export activity as newline-delimited JSON

Use `GET /v1/activity/export` with an `activity:read` key. Every page is audited. Keep the same filters and pass the `Checkfu-Next-Page` header as `page` until the header is absent. Check `Checkfu-Unreadable-Calls` for missing calls. Deployments advertise `activity_export` when available.

Config changes: none.
