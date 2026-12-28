# Confirm a budget edit that would immediately block requests

Budget updates that start blocking model requests immediately now return HTTP 409 with the impact in `error.budget_effect`. Review it, then send `confirm: true` and a nonblank `reason` to apply the edit. The CLI accepts `--confirm` and `--reason`. The check uses current usage at save time.

Config changes: none
