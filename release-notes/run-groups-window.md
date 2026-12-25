# Run groups cover the last 30 days unless you ask for more

`GET /v1/runs?group_by=...` without `from` or `session_id` counts the runs of the 30 days before `to`, or before now. Before, it counted every run kept, up to 90 days, on each request. The listed runs do not change. Send `from` to count a longer time.

Breaking: grouped counts without `from` leave out runs that finished more than 30 days ago.

Config changes: none.
