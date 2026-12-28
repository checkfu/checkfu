# Find the earliest failed run

Use `checkfu runs list --status failed --order asc --limit 1` to find the
earliest failure in the retained run history. The API accepts `order=asc` on
`GET /v1/runs`. A page token keeps the same order. The default stays newest first.

Config changes: none
