# Know when a grouped read leaves groups out

`GET /v1/runs` and `GET /v1/usage` with `group_by` answer at most 100 groups. The answer now has `groups_truncated: true` when more than 100 match. The TypeScript types include it; in Python, read `page.get("groups_truncated")`. To read an agent or a person that is left out, filter by `agent_id`, or on `/v1/runs` by `actor`; to add up everyone, page through the runs.

Config changes: none
