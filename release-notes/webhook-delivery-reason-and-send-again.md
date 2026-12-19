# A failed webhook delivery shows why it failed and can be sent again

The dashboard's webhook delivery page now has a **Reason** row whenever the API has a `last_error` for the delivery. For example, it says when local direct delivery is turned off, or names a DNS failure, a TLS error or a timeout. Any URL in the reason is cut down to its origin, because a destination's path and query can hold a secret.

A failed delivery now has a **Send again** button. It calls `POST /v1/webhooks/{webhook_id}/deliveries/{delivery_id}/redeliver` and opens the new delivery. If the API refuses, for example because the webhook is paused, the page shows its reason.

Config changes: none.
