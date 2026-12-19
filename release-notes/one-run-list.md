# One list and one read route for automation runs

`GET /v1/automation_runs` now takes `outcome` and `order`, so it has every filter the per-automation list had. `GET /v1/automations/{automation_id}/runs` and `GET /v1/automations/{automation_id}/runs/{run}` are marked deprecated in the API description; they keep answering until a later breaking release. Use `GET /v1/automation_runs?automation_id=...` and `GET /v1/automation_runs/{automation_run_id}`.

Config changes: none
