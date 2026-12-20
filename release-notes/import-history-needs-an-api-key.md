`POST /v1/sessions/{id}/import-history` no longer accepts a session token: it writes agent messages, so only an API key may call it. A session token answers 403.
