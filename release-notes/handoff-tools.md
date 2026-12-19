# A run handed to a person says so

An agent takes `handoff_tools`, a list of up to 32 tool names (custom tools included) that hand the work to a person. A session run that completes with its last successful tool call to one of them carries `handed_off: true`; every other run carries `false`. `GET /v1/sessions/{id}/runs?handed_off=true` lists only the handed-off runs, and `false` only the others.

Config changes: none. Tenant storage gains a `handoff_tools` column on agents and agent versions (migration 34).
