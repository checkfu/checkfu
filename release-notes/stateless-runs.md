# One request runs a prompt without keeping a session

`POST /v1/runs` takes an agent, a prompt and an optional `output_schema`. It runs the prompt on a session made for the request, waits up to `timeout_ms` for the run to settle, and returns the run with its reply and parsed output. The session is deleted when the request ends. An agent with `replies_only` set runs without a machine or file tools.

Config changes: none
