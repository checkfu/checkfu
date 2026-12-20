# The audit log records webhooks and environment networking

The workspace audit log now records these changes:

- A webhook created, with its URL and event types.
- A webhook changed, with its URL, event types and status before and after.
- A webhook's signing secret rotated, with the new secret revision.
- A webhook deleted.
- An environment's networking changed, with the networking before and after.

A record never holds a signing secret. A repeated request that changes nothing adds no record: an idempotent create replay, an update to the same values, or a second delete. The audit action is now a closed set in the code.

Config changes: none.
