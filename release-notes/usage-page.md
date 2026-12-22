# Usage reports reject invalid page tokens

`GET /v1/usage` now returns HTTP 400 when a page token is empty or malformed. Omit `page` to start a report and use `next_page` from each response to continue it.

Config changes: none
