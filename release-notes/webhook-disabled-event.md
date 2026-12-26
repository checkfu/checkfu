# A webhook that turns itself off says so

- When a webhook is turned off because its receiver redirects or keeps failing for 24 hours, the workspace's other webhooks get the event `webhook.disabled`, with the webhook's ID and the `reason`: `redirect` or `sustained_failure`. Subscribe a second webhook, on another server, to hear of it; one that is off receives nothing itself. Webhooks that subscribe to `*` get the event too. It can arrive more than once, so receivers should deduplicate by `id`, as for every event.
- The audit log records the same moment as `webhook.disabled`, with the reason.

Config changes: none
