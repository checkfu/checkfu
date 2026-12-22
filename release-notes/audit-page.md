# The audit log rejects invalid page tokens

`GET /v1/audit` returns HTTP 400 for a malformed or empty `page`. Omit it for the first page. To continue, copy the previous response’s `next_page` value and keep the same action filter.

Config changes: none
