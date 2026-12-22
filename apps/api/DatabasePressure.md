# Durable Object storage pressure

The [supported deployment](../docs/self-hosting/deploy.mdx) uses Workers Paid. [Cloudflare's SQLite-backed Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/) specify 10 GB per object and decimal gigabytes. A deployment with a different plan must supply the corresponding limit to the sampler. Pass `null` for an unknown limit. Missing or unreadable sizes always report unknown.

The sampler reads [SQLite database size](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) when existing Session and Tenant alarms finish. It never schedules an alarm. A new isolate has no prior measurement. Signals repeat after ten minutes or a level change, and a restart starts a new sampling window.

The critical level reserves the last 10% (1 GB) for recovery. This allows a 100-row outbox batch at up to 2 MB per SQLite row, a second copy while rewriting it, and 600 MB for indexes, receipts and ongoing writes. The warning level starts one additional reserve earlier at 80%. These margins are planning assumptions. Growth can exhaust a database between observations.

In Analytics Engine, filter on `index1 = 'database_pressure'`. Columns `blob2` through `blob6` give the object type, level, size band, growth direction since the last report from that same live object, and diagnostic source. Each observation contributes one count. Treat sampled totals as estimates. Absence of a point gives no evidence about a quiet object.

Only transitions into warning or critical read payload lengths. Two Tenant statements or three Session statements examine up to eight recent rows per table. The largest sum identifies a recent source of bytes. This estimate excludes indexes and older rows. It cannot establish table totals. The query never reads payloads into application memory.

For a growing Session, inspect settled turn archives first. Existing archive readers follow event sequence and R2 references. Preserve committed local references until the uploaded bytes are verified, then re-read the archived turn before removing any obsolete copy. Pending deliveries, deduplication receipts, scheduling state, active listings and unsettled writes must remain available locally for replay. Leave audit retention to its existing checkpointed hash-chain policy. This sampler makes no changes to the data or retention policies.
