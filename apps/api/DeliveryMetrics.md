# `delivery_observed`

Session drains inspect the first 100 rows by scheduled time and emit at most one observation per kind, state and failure combination. The age and overdue maxima may describe different rows. `blob2` names the item kind, or `session` for the queue itself. Webhook attempts use `webhook`. Each sample reports the time past its scheduled attempt in `double1` and age since enqueue in `double2`, both in milliseconds. A pending retry before its deadline has zero overdue time.

- `blob3` records `due`, `delayed`, `in_flight`, `delivered`, `terminal`, `empty` or `unknown`. A session claim lasts until its lease expires. A failed webhook can reach `terminal`. Mandatory session work keeps retrying.
- `blob4` records `none`, `recipient`, `configuration`, `persistence` or `acknowledgement`. The last means a send succeeded but recording the result failed. Check the recipient for duplicates before replaying.

The following query shows the oldest observed overdue work by kind and minute over five minutes. Filter on `state = 'due'` when checking pending session work. Attempt results retain the delay at the start of the attempt, even after scheduling another retry.

```sql
SELECT blob2 AS kind, blob3 AS state, blob4 AS failure,
       toStartOfMinute(timestamp) AS observed,
       MAX(double1) AS oldest_overdue_ms,
       MAX(double2) AS oldest_age_ms,
       SUM(_sample_interval) AS estimated_observations
FROM checkfu_production_metrics
WHERE index1 = 'delivery_observed'
  AND timestamp > NOW() - INTERVAL '5' MINUTE
GROUP BY kind, state, failure, observed
ORDER BY observed DESC, oldest_overdue_ms DESC
LIMIT 500
```

Treat missing or failed observations as unknown. An empty sample covers only the session that reported it. This query never wakes dormant objects. Sampling can miss a peak. Retries and duplicate points can inflate estimated observations, which count samples and cannot measure unique deliveries.
