# Machine and agent time add up from daily totals

`GET /v1/usage` and the daily series read machine and agent time of whole days from daily totals instead of adding up one row per tool call and per turn. The numbers are the same. Days older than 35 now keep their machine and agent time, as they keep their tokens and cost. Hourly series still read the rows.

Config changes: none. Tenant storage gains two columns on `usage_day_totals` and two triggers (migration 67). The migration fills them from the rows that are kept.
