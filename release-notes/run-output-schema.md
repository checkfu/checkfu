# A session run can ask for a JSON reply of a given shape

`POST /v1/sessions/{session_id}/runs` takes `output_schema`, a JSON Schema the agent's final reply must match, and `output_schema_retries`, how many times a reply that does not match is sent back to the agent with what was wrong (default 0, at most 5). The run returns the parsed value as `output` and the check as `output_grade`.

Config changes: none
