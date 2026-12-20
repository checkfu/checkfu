# Two list filters line up with what they list

- `GET /v1/automation_runs?outcome=succeeded` and `GET /v1/automations/{id}/runs?outcome=succeeded` list the runs that report `status: "succeeded"`, the same runs as `outcome=completed`. Before, `succeeded` answered 400.
- `GET /v1/sessions?metadata=key=value` fills its page with matching sessions. It reads past sessions that do not match, up to 400 per page. Before, matches behind non-matching sessions came back as empty pages with a `next_page`.

Config changes: none.
