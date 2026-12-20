# Manual automation runs reject unexpected input

Sending a body to `POST /v1/automations/{automation_id}/run` now returns 400 instead of starting a run without that input. Send a body such as `{"input":{"item":7}}` to `/run_with_input` on the same automation, or omit the body entirely for `/run`.

Config changes: none.
